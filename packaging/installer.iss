; Inno Setup 6 script for Albumist: per-user install (no admin rights), Start menu shortcut, optional desktop
; shortcut, uninstaller. Built by packaging\build_windows.ps1 after PyInstaller has produced dist\Albumist\:
;
;   iscc /DAppVersion=0.3.0 packaging\installer.iss      ->  dist\Albumist-0.3.0-setup.exe
;
; Uninstalling removes the program only. The albums' working data in %APPDATA%\Albumist stays unless the user
; answers Yes when asked (default No); photos and exported print files are never touched.

#ifndef AppVersion
  #define AppVersion "0.3.0"
#endif

[Setup]
AppId={{DCED4AC9-480F-4020-A2FD-1E596C995319}
AppName=Albumist
AppVersion={#AppVersion}
AppVerName=Albumist {#AppVersion}
AppPublisher=Albumist
VersionInfoVersion={#AppVersion}
DefaultDirName={autopf}\Albumist
DefaultGroupName=Albumist
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\dist
OutputBaseFilename=Albumist-{#AppVersion}-setup
SetupIconFile=icon\albumist.ico
UninstallDisplayIcon={app}\Albumist.exe
UninstallDisplayName=Albumist
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ShowLanguageDialog=auto

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
#if FileExists(CompilerPath + "Languages\Romanian.isl")
Name: "romanian"; MessagesFile: "compiler:Languages\Romanian.isl"
#endif

[CustomMessages]
english.RemoveData=Also delete your Albumist albums (their layouts and thumbnails)?%n%nYour photos and the print files you exported are never touched.
#if FileExists(CompilerPath + "Languages\Romanian.isl")
romanian.RemoveData=Ștergi și albumele Albumist (aranjarea lor și miniaturile)?%n%nPozele tale și fișierele exportate pentru print nu sunt atinse.
#endif

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "..\dist\Albumist\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Albumist"; Filename: "{app}\Albumist.exe"
Name: "{autodesktop}\Albumist"; Filename: "{app}\Albumist.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\Albumist.exe"; Description: "{cm:LaunchProgram,Albumist}"; Flags: nowait postinstall skipifsilent

[Code]
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  DataDir: String;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    DataDir := ExpandConstant('{userappdata}\Albumist');
    if DirExists(DataDir) and not UninstallSilent() then
      if MsgBox(CustomMessage('RemoveData'), mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
        DelTree(DataDir, True, True, True);
  end;
end;
