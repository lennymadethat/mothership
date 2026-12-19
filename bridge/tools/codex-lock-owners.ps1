# Read-only Windows file-owner query. Never calls shutdown/restart APIs.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class CodexLockOwners {
 [StructLayout(LayoutKind.Sequential)] public struct UniqueProcess {public uint pid;public System.Runtime.InteropServices.ComTypes.FILETIME start;}
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] public struct Info {
  public UniqueProcess process;
  [MarshalAs(UnmanagedType.ByValTStr,SizeConst=256)]public string app;
  [MarshalAs(UnmanagedType.ByValTStr,SizeConst=64)]public string service;
  public uint type;public uint status;public uint session;
  [MarshalAs(UnmanagedType.Bool)]public bool restartable;
 }
 [DllImport("rstrtmgr.dll",CharSet=CharSet.Unicode)]static extern int RmStartSession(out uint handle,uint flags,string key);
 [DllImport("rstrtmgr.dll",CharSet=CharSet.Unicode)]static extern int RmRegisterResources(uint handle,uint count,string[] files,uint apps,IntPtr processes,uint services,IntPtr names);
 [DllImport("rstrtmgr.dll")]static extern int RmGetList(uint handle,out uint needed,ref uint count,[In,Out]Info[] infos,ref uint reasons);
 [DllImport("rstrtmgr.dll")]static extern int RmEndSession(uint handle);
 public static Info[] Get(string file) {
  uint h;int e=RmStartSession(out h,0,Guid.NewGuid().ToString("N"));if(e!=0)throw new Exception("start error "+e);
  try {
   e=RmRegisterResources(h,1,new[]{file},0,IntPtr.Zero,0,IntPtr.Zero);if(e!=0)throw new Exception("register error "+e);
   uint n=0,c=0,r=0;e=RmGetList(h,out n,ref c,null,ref r);if(e==0)return new Info[0];if(e!=234)throw new Exception("list error "+e);
   var infos=new Info[n];c=n;e=RmGetList(h,out n,ref c,infos,ref r);if(e!=0)throw new Exception("list error "+e);
   Array.Resize(ref infos,(int)c);return infos;
  }finally {RmEndSession(h);}
 }
}
"@
$folder=Join-Path $env:USERPROFILE '.codex\thread-writer-locks'
$result=@(Get-ChildItem -LiteralPath $folder -Filter '*.lock' -File | Where-Object {$_.BaseName -match '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'} | ForEach-Object {
 try {
  $holders=@([CodexLockOwners]::Get($_.FullName))
  $starts=@{}
  foreach($holder in $holders){
   $stamp=([long]$holder.process.start.dwHighDateTime -shl 32) -bor ([long]$holder.process.start.dwLowDateTime -band 0xffffffffL)
   $starts[[string]$holder.process.pid]=[DateTime]::FromFileTimeUtc($stamp).ToString('o')
  }
  [pscustomobject]@{nativeSessionId=$_.BaseName;pids=@($holders | ForEach-Object {$_.process.pid});processStarts=$starts;error=$null}
 }
 catch { [pscustomobject]@{nativeSessionId=$_.BaseName;pids=@();error='file owner unavailable'} }
})
ConvertTo-Json -InputObject $result -Depth 4 -Compress
