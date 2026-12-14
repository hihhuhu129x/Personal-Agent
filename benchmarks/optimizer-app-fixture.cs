using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

internal sealed class OptimizerFixture : Form
{
    private readonly string marker, mode;
    private readonly Timer cleanup = new Timer { Interval = 100 };
    private NotifyIcon tray;
    private bool handled;

    private OptimizerFixture(string marker, string mode)
    {
        this.marker = marker;
        this.mode = mode;
        Text = "Optimizer validation fixture";
        Width = 350;
        Height = 160;
        ShowInTaskbar = true;
        Shown += delegate {
            using (var self = Process.GetCurrentProcess()) File.WriteAllText(marker + ".pid", self.Id.ToString());
            File.Move(marker + ".pid", marker + ".ready");
        };
        cleanup.Tick += delegate { if (File.Exists(marker + ".stop")) Environment.Exit(0); };
        cleanup.Start();
        FormClosing += OnClosing;
    }

    protected override void WndProc(ref Message message)
    {
        if (message.Msg == 0x10) File.AppendAllText(marker + ".requests", "close\n");
        base.WndProc(ref message);
    }

    private void OnClosing(object sender, FormClosingEventArgs e)
    {
        if (mode == "exit") return;
        if (mode == "restart" && !handled)
        {
            handled = true;
            using (var process = Process.Start(Application.ExecutablePath, "\"" + marker + "-new\" exit")) { }
            return;
        }
        e.Cancel = true;
        if (handled) return;
        handled = true;
        if (mode == "tray")
        {
            tray = new NotifyIcon { Icon = System.Drawing.SystemIcons.Application, Text = "Optimizer validation fixture", Visible = true };
            Hide();
        }
        if (mode == "modal")
        {
            BeginInvoke((Action)(() => {
                File.WriteAllText(marker + ".modal", "save");
                MessageBox.Show(this, "Save the synthetic document?", "Fixture save dialog",
                    MessageBoxButtons.YesNoCancel, MessageBoxIcon.Question, MessageBoxDefaultButton.Button3);
            }));
        }
    }

    [STAThread]
    private static void Main(string[] args)
    {
        if (args.Length != 2) return;
        Application.EnableVisualStyles();
        using (var form = new OptimizerFixture(args[0], args[1])) Application.Run(form);
    }
}
