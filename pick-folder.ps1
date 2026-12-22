# Opens the Windows Explorer "Select folder" window and prints the chosen path as Base64 (UTF-8).
# Prints nothing when the user cancels. Started by server.js; input comes in environment variables:
#   HP_START - folder to start from, HP_TITLE - window title.
# Keep this file ASCII-only: Windows PowerShell reads files without BOM in the ANSI code page.

$ErrorActionPreference = 'Stop'

Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class FolderPicker
{
    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
    private class FileOpenDialog { }

    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFileDialog
    {
        [PreserveSig] int Show(IntPtr owner);
        void SetFileTypes(uint count, IntPtr types);
        void SetFileTypeIndex(uint index);
        void GetFileTypeIndex(out uint index);
        void Advise(IntPtr events, out uint cookie);
        void Unadvise(uint cookie);
        void SetOptions(uint options);
        void GetOptions(out uint options);
        void SetDefaultFolder(IShellItem item);
        void SetFolder(IShellItem item);
        void GetFolder(out IShellItem item);
        void GetCurrentSelection(out IShellItem item);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
        void GetResult(out IShellItem item);
        void AddPlace(IShellItem item, int placement);
        void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string extension);
        void Close(int result);
        void SetClientGuid(ref Guid guid);
    }

    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem
    {
        void BindToHandler(IntPtr context, ref Guid handler, ref Guid iid, out IntPtr result);
        void GetParent(out IShellItem item);
        void GetDisplayName(uint form, [MarshalAs(UnmanagedType.LPWStr)] out string name);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    private static extern void SHCreateItemFromParsingName(string path, IntPtr context, ref Guid iid, out IShellItem item);
    [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, IntPtr processId);
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint from, uint to, bool attach);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();

    private const uint PickFolders = 0x20, ForceFileSystem = 0x40, NoChangeDir = 0x8, PathMustExist = 0x800;
    private const uint FileSystemPath = 0x80058000;
    private const int Cancelled = unchecked((int)0x800704C7);

    private static IShellItem Item(string path)
    {
        Guid iid = typeof(IShellItem).GUID;
        IShellItem item;
        SHCreateItemFromParsingName(path, IntPtr.Zero, ref iid, out item);
        return item;
    }

    public static string Pick(string start, string title)
    {
        SetProcessDPIAware();
        IFileDialog dialog = (IFileDialog)new FileOpenDialog();
        uint options;
        dialog.GetOptions(out options);
        dialog.SetOptions(options | PickFolders | ForceFileSystem | NoChangeDir | PathMustExist);
        Guid client = new Guid("5b0a7f6e-2f0c-4a39-9d55-7c1f3f0f6a21"); // own remembered window size
        dialog.SetClientGuid(ref client);
        if (!string.IsNullOrEmpty(title)) dialog.SetTitle(title);

        // Start next to the current folder, so that its neighbours (e.g. the next day) are one click away.
        if (!string.IsNullOrEmpty(start) && Directory.Exists(start))
        {
            string parent = Path.GetDirectoryName(start.TrimEnd('\\'));
            if (string.IsNullOrEmpty(parent)) dialog.SetFolder(Item(start));
            else { dialog.SetFolder(Item(parent)); dialog.SetFileName(Path.GetFileName(start.TrimEnd('\\'))); }
        }

        // Invisible topmost owner: without it the window could open behind the browser.
        using (Form owner = new Form())
        {
            Rectangle screen = Screen.FromPoint(Cursor.Position).WorkingArea;
            owner.FormBorderStyle = FormBorderStyle.None;
            owner.StartPosition = FormStartPosition.Manual;
            owner.Bounds = new Rectangle(screen.X + screen.Width / 2, screen.Y + screen.Height / 2, 1, 1);
            owner.Opacity = 0;
            owner.ShowInTaskbar = false;
            owner.TopMost = true;
            owner.Show();
            Focus(owner.Handle);

            int result = dialog.Show(owner.Handle);
            if (result == Cancelled) return "";
            Marshal.ThrowExceptionForHR(result);
        }
        IShellItem picked;
        string path;
        dialog.GetResult(out picked);
        picked.GetDisplayName(FileSystemPath, out path);
        return path;
    }

    // Windows lets only the active program move the focus, so join the browser's input for a moment.
    private static void Focus(IntPtr window)
    {
        uint own = GetCurrentThreadId(), active = GetWindowThreadProcessId(GetForegroundWindow(), IntPtr.Zero);
        bool joined = active != 0 && active != own && AttachThreadInput(own, active, true);
        SetForegroundWindow(window);
        if (joined) AttachThreadInput(own, active, false);
    }
}
'@

$path = [FolderPicker]::Pick($env:HP_START, $env:HP_TITLE)
if ($path) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($path)) }
