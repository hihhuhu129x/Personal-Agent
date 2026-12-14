param([ValidateSet(437,65001)][int]$CodePage,[Parameter(Mandatory)][string]$Evidence)
$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
if ([Console]::InputEncoding.CodePage -ne $CodePage -or [Console]::OutputEncoding.CodePage -ne $CodePage) {throw 'Code page mismatch'}
$names='AgentWindow','SmartDiagnosticsPage','OptimizerWindows','OptimizerPage','CleanerWindows','CleanerPage','StoragePolicy','StorageScanContract','StorageWorkerLoader','StorageScanBridge','StorageScratch','StoragePage'
$source=($names | ForEach-Object {[IO.File]::ReadAllText((Join-Path $root "desktop\$_.cs"))}) -join [Environment]::NewLine
$source += @'
namespace PersonalAgent {
 using System;
 using System.Threading;
 using System.IO;
 using System.Threading.Tasks;
 public static class PipeEncodingProbe {
  public static void Run(string root,string tree) {
   using(var bridge=StorageScanBridge.PrepareAsync(new TrustedIntegrity(root),CancellationToken.None).GetAwaiter().GetResult()){
    Console.WriteLine("prepare=ok");
    for(int i=1;i<=2;i++){
     var life=new StorageScanBridge.Lifecycle();
     using(var cancel=new CancellationTokenSource()){
      var r=bridge.Run(StorageScanContract.EncodeRequest(tree,null,"encoding-probe",i),cancel.Token,
       visited=>{if(i==2) cancel.Cancel();},life);
      life.HostCompletion.GetAwaiter().GetResult();
      if(!life.JobEmpty || !life.ChildExited || life.Pid<=0)throw new IOException("drain");
      if(i==1 && (r.Report==null || !Equals(r.Report["status"],"completed")))throw new IOException("scan");
      if(i==2 && r.Code!="cancelled")throw new IOException("cancel: "+r.Code+" callback="+cancel.IsCancellationRequested);
      Console.WriteLine(i==1?"scan=completed jobEmpty=true":"cancel=observed jobEmpty=true");
     }
    }
   }
  }
 }
}
'@
Add-Type -TypeDefinition $source -ReferencedAssemblies System.Windows.Forms,System.Drawing,System.Web.Extensions,System.Runtime.Serialization,System.Xml
$tree=New-Item -ItemType Directory -Path (Join-Path $Evidence 'tree') -ErrorAction Stop
for($i=0;$i -lt 10000;$i++){[IO.File]::WriteAllBytes((Join-Path $tree "$i.txt"),[byte[]]@())}
"cp=$CodePage inputPreamble=$([BitConverter]::ToString([Console]::InputEncoding.GetPreamble()))"
[PersonalAgent.PipeEncodingProbe]::Run($root,$tree.FullName)

& (Join-Path $PSScriptRoot 'desktop-v420-launcher.ps1') -Source $root -Evidence $Evidence -InheritConsole
