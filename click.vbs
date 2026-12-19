' DeepSeek Harness notification click handler.
'
' Windows opens this script for a `dsh-notify:` URI that a toast carries as its
' activation, which is the only way a click can reach the running Harness. The
' script records the session for the Host to consume and then raises the app
' through its own `dsh://open` handler (focusing the window, or starting it).
'
' The Host copies this file into %LOCALAPPDATA%\dsh-windows-notify before it
' registers the protocol, so the registered path is stable across plugin updates.

Option Explicit

Dim args, uri, sessionId, pos, query, parts, part
Dim shell, fso, dir, file, stream
Dim clean, i, ch

If WScript.Arguments.Count = 0 Then WScript.Quit 1
uri = WScript.Arguments(0)

pos = InStr(uri, "?")
If pos = 0 Then WScript.Quit 2
query = Mid(uri, pos + 1)
parts = Split(query, "&")
For Each part In parts
  If Left(part, 8) = "session=" Then sessionId = Mid(part, 9)
Next
If Len(sessionId) = 0 Then WScript.Quit 3

' Keep only the characters a session id can contain, whatever arrived.
clean = ""
For i = 1 To Len(sessionId)
  ch = Mid(sessionId, i, 1)
  If (ch >= "0" And ch <= "9") Or (ch >= "a" And ch <= "z") _
    Or (ch >= "A" And ch <= "Z") Or ch = "-" Or ch = "_" Then
    clean = clean & ch
  End If
Next
If Len(clean) = 0 Then WScript.Quit 4

Set shell = CreateObject("WScript.Shell")
dir = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\dsh-windows-notify"
Set fso = CreateObject("Scripting.FileSystemObject")
If Not fso.FolderExists(dir) Then fso.CreateFolder dir
file = dir & "\pending.txt"
Set stream = fso.CreateTextFile(file, True)
stream.WriteLine clean
stream.Close

' Focus the running window, or start the app, through its own protocol.
On Error Resume Next
CreateObject("Shell.Application").ShellExecute "dsh://open"
On Error GoTo 0
