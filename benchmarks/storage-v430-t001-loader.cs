// T001 probe loader. Launches the scanner from authenticated pipe bytes only.
using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

internal static class PreparedStorageLoader
{
    private const int AssemblyLimit = 1048576;
    private const int RequestLimit = 16384;

    private static string ReadLine(int maximum)
    {
        var value = new StringBuilder();
        while (true)
        {
            int character = Console.Read();
            if (character == '\n') return value.ToString();
            if (character < 0 || value.Length == maximum) throw new IOException("input-limit");
            value.Append((char)character);
        }
    }

    private static int Main(string[] args)
    {
        try
        {
            if (args.Length == 1 && args[0] == "--ping" && ReadLine(4) == "ping")
            {
                Console.WriteLine("host-ready");
                return 0;
            }
            if (args.Length != 0) throw new IOException("probe-arguments");
            var load = Stopwatch.StartNew();
            string expected = ReadLine(64);
            if (!Regex.IsMatch(expected, "\\A[0-9a-f]{64}\\z")) throw new IOException("assembly-hash-syntax");
            int encodedLimit = 4 * ((AssemblyLimit + 2) / 3);
            byte[] bytes = Convert.FromBase64String(ReadLine(encodedLimit));
            if (bytes.Length == 0 || bytes.Length > AssemblyLimit) throw new IOException("assembly-limit");
            string actual;
            using (var sha = SHA256.Create())
                actual = BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
            if (actual != expected)
            {
                Console.WriteLine("bad-assembly");
                return 42;
            }
            Assembly assembly = Assembly.Load(bytes);
            if (!String.IsNullOrEmpty(assembly.Location)) throw new IOException("assembly-location-not-memory");
            MethodInfo scanner = assembly.GetType("StorageT001Probe", true).GetMethod("Run");
            Console.WriteLine("ready|" + actual + "|" + load.Elapsed.TotalMilliseconds.ToString("F3", CultureInfo.InvariantCulture));
            string[] frame = ReadLine(RequestLimit - 1).Split('|');
            if (frame.Length != 2 || frame[0] != "scan" && frame[0] != "live-root" && frame[0] != "live-branch")
                throw new IOException("request-invalid");
            string scope = new UTF8Encoding(false, true).GetString(Convert.FromBase64String(frame[1]));
            Console.WriteLine(scanner.Invoke(null, new object[] { scope, frame[0] }));
            return 0;
        }
        catch (Exception error)
        {
            while (error.InnerException != null) error = error.InnerException;
            string code = Regex.IsMatch(error.Message, "\\A[a-z0-9:-]{1,80}\\z") ? error.Message : error.GetType().Name;
            Console.WriteLine("failure|" + code);
            return 40;
        }
    }
}
