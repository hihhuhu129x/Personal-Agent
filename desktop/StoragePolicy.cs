namespace PersonalAgent
{
    using System;
    using System.Globalization;
    using System.Text.RegularExpressions;
    internal static class StoragePolicy
    {
        // Keep these rules in parity with looksSensitive in tools/github-agent.mjs.
        private const RegexOptions Fold = RegexOptions.IgnoreCase | RegexOptions.CultureInvariant;
        private static readonly Regex CamelBoundary = new Regex("([a-z\\d])([A-Z])");
        private static readonly Regex PrivateWord = new Regex(
            @"(?:^|[.@$/ :_-])(?:credentials?|secrets?|tokens?|passwords?|passwd|auth|api[-_ ]?keys?|private[-_ ]?keys?|wallets?|keypairs?|cookies?)(?:[.@$/ :_-]|$)", Fold);
        private static readonly Regex PrivateShape = new Regex(
            @"^(?:credentials|secrets|id_rsa|id_ed25519)|\.(?:pem|key|pfx|p12)$|(?:sk-(?:(?:proj|test|live)-)?[a-z\d_-]{12,}|gh[pousr]_[a-z\d]{16,}|(?:AKIA|ASIA)[A-Z\d]{16})", Fold);
        private static readonly Regex Device = new Regex(
            @"\A(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|\z)", Fold);
        private static readonly char[] Prohibited = { '\\', '/', ':', '"', '<', '>', '|', '?', '*' };

        internal static bool Sensitive(string component)
        {
            return component.StartsWith(".", StringComparison.Ordinal)
                || String.Equals(component, "$recycle.bin", StringComparison.OrdinalIgnoreCase)
                || String.Equals(component, "system volume information", StringComparison.OrdinalIgnoreCase)
                || PrivateWord.IsMatch(CamelBoundary.Replace(component, "$1-$2"))
                || PrivateShape.IsMatch(component);
        }

        internal static bool SafeComponent(string component)
        {
            if (String.IsNullOrEmpty(component) || component.Length > 255
                || component.EndsWith(".", StringComparison.Ordinal) || component.EndsWith(" ", StringComparison.Ordinal)
                || component.IndexOfAny(Prohibited) >= 0 || Device.IsMatch(component))
                return false;
            for (int i = 0; i < component.Length; i++)
            {
                UnicodeCategory category = CharUnicodeInfo.GetUnicodeCategory(component, i);
                if (category == UnicodeCategory.Control || category == UnicodeCategory.Format) return false;
                if (!Char.IsSurrogate(component[i])) continue;
                if (!Char.IsSurrogatePair(component, i)) return false;
                i++;
            }
            return true;
        }

        internal static bool SafeRelative(string path)
        {
            if (String.IsNullOrEmpty(path) || path.Length > 8447) return false;
            foreach (string component in path.Split('\\'))
                if (!SafeComponent(component) || Sensitive(component)) return false;
            return true;
        }

        internal static bool HasLocalDrive(string root)
        {
            return root != null && root.Length >= 3 && root.Length <= 8194
                && ((root[0] >= 'A' && root[0] <= 'Z') || (root[0] >= 'a' && root[0] <= 'z'))
                && root[1] == ':' && root[2] == '\\';
        }

        internal static string RootError(string root)
        {
            if (!HasLocalDrive(root)) return "invalid-scope";
            if (root.Length == 3) return null;
            string[] components = root.Substring(3).Split('\\');
            if (components.Length > 32) return "invalid-scope";
            foreach (string name in components)
            {
                if (!SafeComponent(name)) return "invalid-scope";
                if (Sensitive(name)) return "sensitive-scope";
            }
            return null;
        }
    }
}
