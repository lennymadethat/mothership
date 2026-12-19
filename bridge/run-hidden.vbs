' Launches the bridge with no visible window (used by the scheduled task).
' Supervises node in a loop: if the bridge process dies, respawn after 5s.
' This keeps the scheduled task "Running" so stopping the task kills the bridge,
' and a node crash doesn't leave the machine dark until next logon.
'
' SINGLE-INSTANCE GUARD (2026-10-02, Q6 - replaces the 2026-08-15 CommandLine
' match). A second copy of this loop would spawn a second bridge.js, and both
' would fight over the one 'bridge' WebSocket slot on the hub. The old guard
' asked WMI for every wscript.exe CommandLine and looked for this script's
' path. CommandLine reads NULL across integrity levels, so a Medium supervisor
' (the Startup-folder .lnk) and the elevated scheduled-task supervisor each saw
' "no duplicate" and both ran; on 2026-10-02 the Medium one won the respawn
' after a bridge.update and the bridge came back non-elevated (incident
' 2026-10-02-bridge-update-respawns-at-medium-integrity).
'
' Now: this supervisor holds data\supervisor.lock OPEN FOR WRITE for its whole
' life. The kernel enforces that sharing lock across integrity levels and
' drops it the instant the process dies, so a second copy fails to open it
' (err 70, Permission denied) and exits, and a crash can never leave a stale
' lock behind - the handle IS the lock, there is no marker to go stale.
' Verified 2026-10-02 (scratch test): second instance exits at once; a fresh
' instance acquires the lock the moment the holder dies.
Dim shell, fso, dir, lockHandle
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = dir

Function AcquireSupervisorLock()
  On Error Resume Next
  If Not fso.FolderExists(dir & "\data") Then fso.CreateFolder dir & "\data"
  Err.Clear
  ' 8 = ForAppending, True = create. The handle stays open until this process ends.
  Set lockHandle = fso.OpenTextFile(dir & "\data\supervisor.lock", 8, True)
  AcquireSupervisorLock = (Err.Number = 0)
  If Err.Number = 0 Then lockHandle.WriteLine "supervisor started " & Now
  On Error Goto 0
End Function

If Not AcquireSupervisorLock() Then
  ' Refusals go to their OWN file. bridge.log is held open by the live bridge's
  ' cmd redirection and a second supervisor at a lower integrity level gets
  ' err 70 trying to append to it (measured 2026-10-02: Medium copy refused
  ' correctly but its line never landed). Nothing holds supervisor-guard.log.
  On Error Resume Next
  Dim guardLog
  Set guardLog = fso.OpenTextFile(dir & "\data\supervisor-guard.log", 8, True)
  guardLog.WriteLine Now & " [supervisor] another supervisor holds data\supervisor.lock - exiting instead of starting a competing bridge (this copy: " & WScript.ScriptFullName & ")"
  guardLog.Close
  On Error Goto 0
  WScript.Quit
End If

Const MAX_LOG = 10485760 ' 10 MB - rotate so an always-on box never fills its disk
Do
  On Error Resume Next
  If fso.FileExists(dir & "\data\bridge.log") Then
    If fso.GetFile(dir & "\data\bridge.log").Size > MAX_LOG Then
      If fso.FileExists(dir & "\data\bridge.log.1") Then fso.DeleteFile dir & "\data\bridge.log.1", True
      fso.MoveFile dir & "\data\bridge.log", dir & "\data\bridge.log.1"
    End If
  End If
  On Error Goto 0
  ' Prefer absolute node path - scheduled tasks / thin PATH often lack `node`.
  Dim nodeCmd
  nodeCmd = """C:\Program Files\nodejs\node.exe"""
  If Not fso.FileExists("C:\Program Files\nodejs\node.exe") Then nodeCmd = "node"
  shell.Run "cmd /c " & nodeCmd & " bridge.js >> data\bridge.log 2>&1", 0, True
  WScript.Sleep 5000
Loop
