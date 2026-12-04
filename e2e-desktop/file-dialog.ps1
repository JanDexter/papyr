# Answers the app's native Windows file dialog through UI Automation, as a
# person would: fills in "File name" and presses Open or Save. Used by
# desktop.spec.ts, because Playwright cannot reach a native dialog.
#
#   file-dialog.ps1 -ProcessId <pid> -Paths '<file>[|<file>...]'
#
# Several paths must share a folder: the dialog is first pointed at that
# folder, then given the quoted names, which is how it takes a multi-select.
param(
  [Parameter(Mandatory)][int]$ProcessId,
  # '|'-separated: file names can contain commas.
  [Parameter(Mandatory)][string]$Paths,
  [int]$TimeoutSeconds = 20
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]
$C = [System.Windows.Automation.PropertyCondition]
$Scope = [System.Windows.Automation.TreeScope]

function Find-Dialog([int]$Seconds = $TimeoutSeconds) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  $isDialog = New-Object $C($A::ClassNameProperty, '#32770')
  $ofApp = New-Object $C($A::ProcessIdProperty, $ProcessId)
  do {
    # A dialog owned by the app's window can show up beside it at the top
    # level or beneath it, depending on the Windows build: look in both.
    $d = $A::RootElement.FindFirst($Scope::Children, (New-Object System.Windows.Automation.AndCondition($ofApp, $isDialog)))
    if ($d) { return $d }
    foreach ($w in $A::RootElement.FindAll($Scope::Children, $ofApp)) {
      $d = $w.FindFirst($Scope::Children, $isDialog)
      if ($d) { return $d }
    }
    if ($Seconds -le 0) { return $null }
    Start-Sleep -Milliseconds 200
  } while ((Get-Date) -lt $deadline)
  throw "no file dialog from process $ProcessId within $Seconds s"
}

function Find-NameField($dialog) {
  # "File name" is the Edit with id 1148 in the Open dialog (inside a
  # ComboBoxEx32 and a ComboBox that share the id) and 1001 in the Save
  # dialog. UI Automation reports both as panes, so match on the class.
  foreach ($id in '1148', '1001') {
    $cond = New-Object System.Windows.Automation.AndCondition(
      (New-Object $C($A::AutomationIdProperty, $id)),
      (New-Object $C($A::ClassNameProperty, 'Edit')))
    $edit = $dialog.FindFirst($Scope::Descendants, $cond)
    if ($edit) { return $edit }
  }
  throw 'the dialog has no File name field'
}

# Plain window messages, which need no keyboard focus: Windows does not let
# a background process take focus, so typing and Enter would be refused.
Add-Type -Namespace Papyr -Name Win32 -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode)]
public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, string lParam);
[DllImport("user32.dll")]
public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
'@
$WM_SETTEXT = 0x000C
$WM_COMMAND = 0x0111
$IDOK = 1

function Submit($dialog, [string]$text) {
  $edit = Find-NameField $dialog
  [void][Papyr.Win32]::SendMessage([IntPtr]$edit.Current.NativeWindowHandle, $WM_SETTEXT, [IntPtr]::Zero, $text)
  # IDOK is what the Open/Save button sends its dialog.
  [void][Papyr.Win32]::PostMessage([IntPtr]$dialog.Current.NativeWindowHandle, $WM_COMMAND, [IntPtr]$IDOK, [IntPtr]::Zero)
}

$List = @($Paths -split '\|' | Where-Object { $_ })
$dialog = Find-Dialog
if ($List.Count -eq 1) {
  Submit $dialog $List[0]
} else {
  $dirs = @($List | ForEach-Object { Split-Path -Parent $_ } | Select-Object -Unique)
  if ($dirs.Count -ne 1) { throw 'a multi-select must come from one folder' }
  Submit $dialog $dirs[0]          # navigates there
  Start-Sleep -Milliseconds 800
  Submit $dialog (($List | ForEach-Object { '"' + (Split-Path -Leaf $_) + '"' }) -join ' ')
}

# Wait for the dialog to close, so the caller knows it was accepted. (A
# cached element of a closed window does not fail when read, so ask afresh.)
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
while ((Get-Date) -lt $deadline) {
  if (-not (Find-Dialog 0)) { exit 0 }
  Start-Sleep -Milliseconds 200
}
throw 'the file dialog did not close'
