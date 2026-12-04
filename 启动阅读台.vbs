' 启动阅读台（无窗口后台运行）
Dim shell, fso, appDir
Set fso = CreateObject("Scripting.FileSystemObject")
appDir = fso.GetParentFolderName(WScript.ScriptFullName) & "\app"
Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = appDir
shell.Run "cmd /c npm start > data\server.log 2>&1", 0, False
' 等服务器起来后自动打开浏览器
WScript.Sleep 4000
shell.Run "http://127.0.0.1:6161", 1, False
