// hand.cs — the Mothership GUI hand (slice 2 of the PC operator controller).
//
// Lenny's own tool on Lenny's own machine. A long-lived child of the elevated
// bridge (lib/hand.js spawns it on the first hand.arm, never at boot), talking
// JSON lines over stdio. The contract is hand/PROTOCOL.md; the picks (stop key,
// grant key, tiers, an exclusion list that is empty on purpose) live in
// hand/policy.json and are read from there, never restated in code.
//
// Three threads, each for one reason:
//   * stdin thread (Main) reads requests. selfcheck / arm / disarm / release
//     are answered right there, so a stop is never stuck behind an act.
//   * input thread (STA) owns a hidden message window: the RegisterHotKey stop
//     and grant keys, the WH_*_LL human-touch hooks and the indicator. It only
//     pumps messages, so a slow UIA call can never delay a hook (Windows
//     silently unhooks LL hooks that stall) or the stop key.
//   * command thread (MTA, as UIA asks of its clients) runs every other command
//     one at a time. A second one while the first is in flight is answered
//     `busy`, never queued (Act rule 2).
//
// Every reply is law-2 shaped: { ok, status: done|partial|error|refused|busy|
// stopped|locked, reason }. A refusal names its reason; nothing returns an
// empty success. Only JSON lines go to stdout; diagnostics go to stderr.
//
// Hard lines held here, not in any brain: no SendKeys (System.Windows.Forms is
// not even referenced — build-hand.ps1 compiles with /noconfig); no MoveWindow,
// SetWindowPos, maximize, restore or snap of anyone's window. The single
// window-state change is close-own-tab putting Lenny's Notepad back to
// minimized when opening the hand's own tab had un-minimized it.
// close-leftover (an earlier run's tab, only on Lenny's tap) closes that one
// tab after re-proving it is the Watcher's and never restores or minimizes
// anything; notepad-tabs only reads, and names none of Lenny's tabs.
using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Automation;

namespace MothershipHand
{
    /* ------------------------------------------------------------ Win32 -- */

    static class N
    {
        public const uint GA_ROOT = 2, GA_ROOTOWNER = 3;
        public const int SW_MINIMIZE = 6;
        public const uint WM_HOTKEY = 0x0312, WM_PAINT = 0x000F, WM_NCHITTEST = 0x0084, WM_MOUSEACTIVATE = 0x0021,
            WM_ERASEBKGND = 0x0014, WM_SETTEXT = 0x000C, WM_GETTEXT = 0x000D, WM_GETTEXTLENGTH = 0x000E, WM_APP = 0x8000;
        public const uint MOD_ALT = 1, MOD_CONTROL = 2, MOD_SHIFT = 4, MOD_WIN = 8, MOD_NOREPEAT = 0x4000;
        public const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
        public const uint KEYEVENTF_EXTENDEDKEY = 1, KEYEVENTF_KEYUP = 2, KEYEVENTF_UNICODE = 4, KEYEVENTF_SCANCODE = 8;
        public const uint MOUSEEVENTF_MOVE = 1, MOUSEEVENTF_LEFTDOWN = 2, MOUSEEVENTF_LEFTUP = 4, MOUSEEVENTF_WHEEL = 0x800,
            MOUSEEVENTF_VIRTUALDESK = 0x4000, MOUSEEVENTF_ABSOLUTE = 0x8000;
        public const uint SMTO_ABORTIFHUNG = 2;

        public delegate IntPtr WndProc(IntPtr h, uint m, IntPtr w, IntPtr l);
        public delegate IntPtr HookProc(int code, IntPtr w, IntPtr l);
        public delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
        public delegate bool MonitorEnumProc(IntPtr hMon, IntPtr hdc, ref RECT r, IntPtr l);

        [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
        [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
        [StructLayout(LayoutKind.Sequential)] public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public POINT pt; }
        [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct MONITORINFOEX { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice; }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct WNDCLASSEX { public uint cbSize; public uint style; public WndProc lpfnWndProc; public int cbClsExtra, cbWndExtra; public IntPtr hInstance, hIcon, hCursor, hbrBackground; public string lpszMenuName, lpszClassName; public IntPtr hIconSm; }
        [StructLayout(LayoutKind.Sequential)]
        public struct PAINTSTRUCT { public IntPtr hdc; public int fErase; public RECT rcPaint; public int fRestore, fIncUpdate; [MarshalAs(UnmanagedType.ByValArray, SizeConst = 32)] public byte[] rgbReserved; }
        // INPUT is 40 bytes on x64 (proven on Workstation, review lens 4); selfcheck reports Marshal.SizeOf live.
        [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
        [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
        [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFO { public int cb; public string lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
        [StructLayout(LayoutKind.Sequential)] public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

        [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
        [DllImport("user32.dll")] public static extern IntPtr GetThreadDpiAwarenessContext();
        [DllImport("user32.dll")] public static extern bool AreDpiAwarenessContextsEqual(IntPtr a, IntPtr b);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
        [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
        [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int max);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder sb, int max);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
        [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
        [DllImport("user32.dll")] public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc cb, IntPtr l);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetMonitorInfo(IntPtr hMon, ref MONITORINFOEX mi);
        [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr hMon, int type, out uint dx, out uint dy);
        [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
        [DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint action, uint p, ref uint v, uint w);
        [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO l);
        [DllImport("user32.dll", SetLastError = true)] public static extern bool RegisterHotKey(IntPtr h, int id, uint mods, uint vk);
        [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr h, int id);
        [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SetWindowsHookEx(int id, HookProc p, IntPtr hMod, uint tid);
        [DllImport("user32.dll")] public static extern bool UnhookWindowsHookEx(IntPtr h);
        [DllImport("user32.dll")] public static extern IntPtr CallNextHookEx(IntPtr h, int code, IntPtr w, IntPtr l);
        [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vk);
        [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
        [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint type);
        // `type` keystrokes go through the TARGET thread's layout, never the hand's own.
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern short VkKeyScanExW(char ch, IntPtr hkl);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern uint MapVirtualKeyExW(uint code, uint type, IntPtr hkl);
        [DllImport("user32.dll")] public static extern IntPtr GetKeyboardLayout(uint tid);
        [DllImport("user32.dll")] public static extern short GetKeyState(int vk);
        // flags 0x4 = leave the kernel keyboard state (a pending dead key) untouched (Win10 1607+).
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int ToUnicodeEx(uint vk, uint scan, byte[] state, [Out, MarshalAs(UnmanagedType.LPArray)] char[] buf, int cch, uint flags, IntPtr hkl);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "SendMessageTimeoutW")]
        public static extern IntPtr SendMessageTimeoutStr(IntPtr h, uint msg, IntPtr w, string l, uint flags, uint timeout, out IntPtr result);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageTimeoutW")]
        public static extern IntPtr SendMessageTimeoutSb(IntPtr h, uint msg, IntPtr w, StringBuilder l, uint flags, uint timeout, out IntPtr result);
        [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW")]
        public static extern IntPtr SendMessageTimeoutPtr(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern ushort RegisterClassEx(ref WNDCLASSEX wc);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateWindowEx(uint ex, string cls, string name, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
        [DllImport("user32.dll")] public static extern bool DestroyWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern IntPtr DefWindowProc(IntPtr h, uint m, IntPtr w, IntPtr l);
        [DllImport("user32.dll")] public static extern int GetMessage(out MSG m, IntPtr h, uint a, uint b);
        [DllImport("user32.dll")] public static extern bool TranslateMessage(ref MSG m);
        [DllImport("user32.dll")] public static extern IntPtr DispatchMessage(ref MSG m);
        [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
        [DllImport("user32.dll")] public static extern bool SetLayeredWindowAttributes(IntPtr h, uint key, byte alpha, uint flags);
        [DllImport("user32.dll")] public static extern IntPtr BeginPaint(IntPtr h, out PAINTSTRUCT ps);
        [DllImport("user32.dll")] public static extern bool EndPaint(IntPtr h, ref PAINTSTRUCT ps);
        [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetModuleHandle(string n);
        [DllImport("advapi32.dll", SetLastError = true)] public static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr tok);
        [DllImport("advapi32.dll", SetLastError = true)] public static extern bool GetTokenInformation(IntPtr tok, int cls, IntPtr buf, int len, out int ret);
        [DllImport("advapi32.dll")] public static extern IntPtr GetSidSubAuthority(IntPtr sid, uint i);
        [DllImport("advapi32.dll")] public static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
        [DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetProcessTimes(IntPtr h, out long creation, out long exit, out long kernel, out long user);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool QueryFullProcessImageName(IntPtr h, uint flags, StringBuilder sb, ref int size);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
        [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
        [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr h);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool GetUserObjectInformation(IntPtr h, int idx, StringBuilder sb, int len, out int needed);
        [DllImport("wtsapi32.dll", EntryPoint = "WTSQuerySessionInformationW", SetLastError = true)]
        public static extern bool WTSQuerySessionInformation(IntPtr server, int session, int cls, out IntPtr buf, out int bytes);
        [DllImport("wtsapi32.dll")] public static extern void WTSFreeMemory(IntPtr p);
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);
        [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")] public static extern int DwmGetWindowAttributeInt(IntPtr h, int attr, out int v, int size);
        public const uint GW_OWNER = 4, TH32CS_SNAPPROCESS = 2;
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
        [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct PROCESSENTRY32 { public uint dwSize, cntUsage, th32ProcessID; public IntPtr th32DefaultHeapID; public uint th32ModuleID, cntThreads, th32ParentProcessID; public int pcPriClassBase; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile; }
        [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32FirstW")] public static extern bool Process32First(IntPtr snap, ref PROCESSENTRY32 pe);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32NextW")] public static extern bool Process32Next(IntPtr snap, ref PROCESSENTRY32 pe);
        [DllImport("ntdll.dll")] public static extern int NtQueryInformationProcess(IntPtr h, int cls, IntPtr buf, int len, out int ret);
    }

    /* ------------------------------------------------------------- JSON -- */

    // An ordered JSON object: replies read in the order PROTOCOL.md lists them.
    class J
    {
        public readonly List<KeyValuePair<string, object>> Items = new List<KeyValuePair<string, object>>();
        public J Set(string k, object v)
        {
            for (int i = 0; i < Items.Count; i++)
                if (Items[i].Key == k) { Items[i] = new KeyValuePair<string, object>(k, v); return this; }
            Items.Add(new KeyValuePair<string, object>(k, v));
            return this;
        }
        public object Get(string k)
        {
            foreach (var kv in Items) if (kv.Key == k) return kv.Value;
            return null;
        }
    }

    // A small hand-rolled writer + reader: no third-party package, no extra GAC reference.
    static class Json
    {
        public static string Write(object v) { var sb = new StringBuilder(); W(sb, v); return sb.ToString(); }

        static void W(StringBuilder sb, object v)
        {
            if (v == null) { sb.Append("null"); return; }
            if (v is string) { Str(sb, (string)v); return; }
            if (v is bool) { sb.Append((bool)v ? "true" : "false"); return; }
            if (v is J)
            {
                sb.Append('{'); bool first = true;
                foreach (var kv in ((J)v).Items) { if (!first) sb.Append(','); first = false; Str(sb, kv.Key); sb.Append(':'); W(sb, kv.Value); }
                sb.Append('}'); return;
            }
            if (v is IDictionary<string, object>)
            {
                sb.Append('{'); bool first = true;
                foreach (var kv in (IDictionary<string, object>)v) { if (!first) sb.Append(','); first = false; Str(sb, kv.Key); sb.Append(':'); W(sb, kv.Value); }
                sb.Append('}'); return;
            }
            if (v is IntPtr) { sb.Append(((IntPtr)v).ToInt64().ToString(CultureInfo.InvariantCulture)); return; }
            if (v is int || v is long || v is short || v is byte || v is sbyte || v is ushort)
            { sb.Append(Convert.ToInt64(v).ToString(CultureInfo.InvariantCulture)); return; }
            if (v is uint || v is ulong) { sb.Append(Convert.ToUInt64(v).ToString(CultureInfo.InvariantCulture)); return; }
            if (v is double || v is float || v is decimal)
            {
                double d = Convert.ToDouble(v);
                if (double.IsNaN(d) || double.IsInfinity(d)) sb.Append("null");
                else sb.Append(d.ToString("R", CultureInfo.InvariantCulture));
                return;
            }
            if (v is IEnumerable)
            {
                sb.Append('['); bool first = true;
                foreach (object o in (IEnumerable)v) { if (!first) sb.Append(','); first = false; W(sb, o); }
                sb.Append(']'); return;
            }
            Str(sb, v.ToString());
        }

        static void Str(StringBuilder sb, string s)
        {
            sb.Append('"');
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    default:
                        // Control chars and the two JS line separators are escaped so a
                        // reply can never split into two lines on the pipe.
                        if (c < 0x20 || c == (char)0x2028 || c == (char)0x2029) sb.Append("\\u").Append(((int)c).ToString("x4"));
                        else sb.Append(c);
                        break;
                }
            }
            sb.Append('"');
        }

        public static object Parse(string s) { int i = 0; object v = Val(s, ref i); Ws(s, ref i); if (i != s.Length) throw new FormatException("trailing text at " + i); return v; }

        static void Ws(string s, ref int i) { while (i < s.Length && char.IsWhiteSpace(s[i])) i++; }

        static object Val(string s, ref int i)
        {
            Ws(s, ref i);
            if (i >= s.Length) throw new FormatException("unexpected end");
            char c = s[i];
            if (c == '{')
            {
                var d = new Dictionary<string, object>(); i++; Ws(s, ref i);
                if (i < s.Length && s[i] == '}') { i++; return d; }
                while (true)
                {
                    Ws(s, ref i); string k = StrVal(s, ref i); Ws(s, ref i);
                    if (i >= s.Length || s[i] != ':') throw new FormatException("expected : at " + i);
                    i++; d[k] = Val(s, ref i); Ws(s, ref i);
                    if (i < s.Length && s[i] == ',') { i++; continue; }
                    if (i < s.Length && s[i] == '}') { i++; return d; }
                    throw new FormatException("expected , or } at " + i);
                }
            }
            if (c == '[')
            {
                var l = new List<object>(); i++; Ws(s, ref i);
                if (i < s.Length && s[i] == ']') { i++; return l; }
                while (true)
                {
                    l.Add(Val(s, ref i)); Ws(s, ref i);
                    if (i < s.Length && s[i] == ',') { i++; continue; }
                    if (i < s.Length && s[i] == ']') { i++; return l; }
                    throw new FormatException("expected , or ] at " + i);
                }
            }
            if (c == '"') return StrVal(s, ref i);
            if (s.Length - i >= 4 && string.CompareOrdinal(s, i, "true", 0, 4) == 0) { i += 4; return true; }
            if (s.Length - i >= 5 && string.CompareOrdinal(s, i, "false", 0, 5) == 0) { i += 5; return false; }
            if (s.Length - i >= 4 && string.CompareOrdinal(s, i, "null", 0, 4) == 0) { i += 4; return null; }
            int st = i;
            while (i < s.Length && "+-0123456789.eE".IndexOf(s[i]) >= 0) i++;
            if (st == i) throw new FormatException("unexpected '" + c + "' at " + i);
            string num = s.Substring(st, i - st);
            long lv;
            if (num.IndexOfAny(new[] { '.', 'e', 'E' }) < 0 && long.TryParse(num, NumberStyles.Integer, CultureInfo.InvariantCulture, out lv)) return lv;
            return double.Parse(num, NumberStyles.Float, CultureInfo.InvariantCulture);
        }

        static string StrVal(string s, ref int i)
        {
            if (i >= s.Length || s[i] != '"') throw new FormatException("expected string at " + i);
            i++; var sb = new StringBuilder();
            while (i < s.Length)
            {
                char c = s[i++];
                if (c == '"') return sb.ToString();
                if (c != '\\') { sb.Append(c); continue; }
                if (i >= s.Length) break;
                char e = s[i++];
                switch (e)
                {
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'u':
                        if (i + 4 > s.Length) throw new FormatException("bad \\u escape");
                        sb.Append((char)int.Parse(s.Substring(i, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture)); i += 4; break;
                    default: sb.Append(e); break;
                }
            }
            throw new FormatException("unterminated string");
        }
    }

    /* ----------------------------------------------------------- policy -- */

    class HotKey { public uint Mods; public uint Vk; public string Combo; }

    // hand/policy.json, read at start and again at every arm. Lenny's picks are
    // only ever READ here — this file holds no defaults for keys or tiers.
    class Policy
    {
        public HotKey Stop, Grant;
        public List<string> ReadPaths = new List<string>(), ClickPaths = new List<string>();
        public List<string> ExclPaths = new List<string>(), ExclTitles = new List<string>();

        public static Policy Load(string path, out string err)
        {
            err = null;
            try
            {
                if (string.IsNullOrEmpty(path)) { err = "no --policy path given"; return null; }
                var root = Json.Parse(File.ReadAllText(path, Encoding.UTF8)) as Dictionary<string, object>;
                if (root == null) { err = "policy.json is not an object"; return null; }
                var p = new Policy();
                var keys = Hand.D(root, "keys");
                p.Stop = Key(Hand.D(keys, "stop"), out err); if (p.Stop == null) { err = "keys.stop: " + err; return null; }
                p.Grant = Key(Hand.D(keys, "grant"), out err); if (p.Grant == null) { err = "keys.grant: " + err; return null; }
                var tiers = Hand.D(root, "tiers");
                p.ReadPaths = Strs(Hand.Get(Hand.D(tiers, "read"), "paths"));
                p.ClickPaths = Strs(Hand.Get(Hand.D(tiers, "click"), "paths"));
                var ex = Hand.D(root, "excluded");
                p.ExclPaths = Strs(Hand.Get(ex, "paths"));
                p.ExclTitles = Strs(Hand.Get(ex, "titleKeywords"));
                if (p.ReadPaths.Count == 0 || p.ClickPaths.Count == 0) { err = "tiers.read/click paths missing"; return null; }
                return p;
            }
            catch (Exception e) { err = e.GetType().Name + ": " + e.Message; return null; }
        }

        static List<string> Strs(object o)
        {
            var r = new List<string>();
            var l = o as List<object>;
            if (l != null) foreach (var x in l) if (x is string && ((string)x).Length > 0) r.Add((string)x);
            return r;
        }

        static HotKey Key(Dictionary<string, object> d, out string err)
        {
            err = null;
            if (d == null) { err = "missing"; return null; }
            long vk = Hand.L(d, "vk", 0);
            if (vk <= 0 || vk > 254) { err = "vk missing or out of range"; return null; }
            var mods = Hand.Get(d, "mods") as List<object>;
            if (mods == null || mods.Count == 0) { err = "mods missing"; return null; }
            uint m = 0; var names = new List<string>();
            foreach (var x in mods)
            {
                string s = (Convert.ToString(x) ?? "").ToLowerInvariant();
                if (s == "ctrl" || s == "control") { m |= N.MOD_CONTROL; names.Add("Ctrl"); }
                else if (s == "alt") { m |= N.MOD_ALT; names.Add("Alt"); }
                else if (s == "shift") { m |= N.MOD_SHIFT; names.Add("Shift"); }
                else if (s == "win") { m |= N.MOD_WIN; names.Add("Win"); }
                else { err = "unknown modifier " + s; return null; }
            }
            names.Add(Hand.S(d, "key") ?? ("vk" + vk));
            return new HotKey { Mods = m, Vk = (uint)vk, Combo = string.Join("+", names) };
        }
    }

    // A named refusal / error thrown from deep inside a command; the dispatcher
    // turns it into the law-2 row. Nothing is ever swallowed into a success.
    class HandFail : Exception
    {
        public readonly string Status; public readonly string Reason; public readonly J Extra;
        public HandFail(string status, string reason) : base(reason) { Status = status; Reason = reason; }
        public HandFail(string status, string reason, J extra) : base(reason) { Status = status; Reason = reason; Extra = extra; }
    }

    class Mon { public int Index; public string Device; public int L, T, W, H; public uint Dpi; public bool Primary; }
    class Win { public IntPtr Hwnd; public uint Pid; public string Image, Exe, Title, Class, Tier; }
    // PidStart = that process's start time (ProcessStart), Il = its integrity level, both read at open.
    class OwnTab { public IntPtr Hwnd; public uint Pid; public string TabName, Path; public bool WasMinimized; public long At; public string PidStart, Il; }
    class Desk { public string Name; public bool Locked; public string Connect, Flags; public string Reason; }
    class Focus { public IntPtr Fg; public bool FgOk; public bool In; public string Type, Name, AutomationId; public bool IsPassword, IsLink, Money, OnTarget = true; }
    // One act's context: the stop generation snapshotted before the armed
    // check, the target window, whether it is Notepad (whose active tab must
    // stay the hand's), and how many input units have gone out so far. Tab,
    // when set, is the one tab that must stay active (a close names its tab).
    class ActCtx { public int Gen; public IntPtr Root; public bool Notepad; public int Sent; public string Tab; }
    class Chord { public List<ushort> Mods = new List<ushort>(); public ushort Key; public string Name; }

    // A UIA call that CHANGES something. Its worker thread can outlive the
    // deadline, so the call goes out only through Go(): the act's guard (stop,
    // armed, own tab) is re-checked there and the gate flips idle->sent
    // atomically. A deadline first flips idle->abandoned, so a late thread can
    // never send after the reply said nothing was sent; a deadline that finds
    // `sent` is reported `partial`, never `refused`.
    class SendGate
    {
        int state;   // 0 idle, 1 abandoned, 2 sent
        readonly Action check;
        public SendGate(Action check) { this.check = check; }
        public void Go()
        {
            if (check != null) check();
            if (Interlocked.CompareExchange(ref state, 2, 0) != 0) throw new HandFail("refused", "UIA timeout");
        }
        public bool Abandon() { return Interlocked.CompareExchange(ref state, 1, 0) != 2; }   // true = it never went out
    }

    /* ------------------------------------------------------------- hand -- */

    static class Hand
    {
        // -------- process-wide state
        static string policyPath, shotsDir, scratchDir, policyError;
        static Policy policy;
        static string il = "unknown", elevationType = "unknown";
        static bool elevated, dpiAwareSet;
        static volatile bool armed;
        static int stopGen;                       // bumped by every stop path; an op compares its snapshot
        static volatile bool inFlight;            // an act is moving things: a human touch stops it
        static volatile bool touchStopped;        // one touch-stop per op
        static volatile int currentStep = -1;     // -1 = no step (null on the wire)
        static volatile string lastStopBy;
        static volatile string busyWith;
        static int busy;                          // 0/1: one queued-class command at a time
        static long grantAt, grantUsedAt;         // a grant is good for ONE use, within GrantFreshMs
        const int GrantFreshMs = 10000;
        static readonly object inputLock = new object();
        static readonly Dictionary<ushort, ushort> heldKeys = new Dictionary<ushort, ushort>();   // vk -> scan | ext<<15
        static bool heldLeft;
        static readonly Dictionary<string, J> receipts = new Dictionary<string, J>();
        static readonly List<OwnTab> ownTabs = new List<OwnTab>();
        static readonly IntPtr Sig = new IntPtr(0x4D534844);   // "MSHD" in dwExtraInfo: the hand's own input
        static readonly Regex Money = new Regex(@"\b(buy|sell|trade|order|transfer|pay|send money|wire|withdraw)\b", RegexOptions.IgnoreCase);
        static readonly Regex AgentTitle = new Regex(@"claude|codex|copilot|chatgpt|gemini|aider|wispr", RegexOptions.IgnoreCase);
        static readonly List<string> AgentImages = new List<string> { "\\AnthropicClaude\\", "\\Claude_", "\\claude.exe", "\\ChatGPT.exe", "\\OpenAI.Codex_", "\\M365Copilot.exe", "\\Microsoft.Copilot_", "\\Copilot\\Application\\", "\\WisprFlow\\", "\\Wispr Flow.exe" };
        // A live agent inside a terminal is found by the processes the window hosts.
        static readonly Regex AgentExe = new Regex(@"^(claude|codex|aider|gemini|grok|agy|opencode|copilot|cursor-agent|goose)(\.exe)?$", RegexOptions.IgnoreCase);
        static readonly Regex ScriptHost = new Regex(@"^(node|bun|deno|python|pythonw|py)\.exe$", RegexOptions.IgnoreCase);
        static readonly Regex AgentCmd = new Regex(@"claude|codex|aider|gemini|grok|opencode|copilot", RegexOptions.IgnoreCase);
        // Mail and chat clients: their links are refused by name (policy.refuseByName).
        static readonly List<string> MailChatImages = new List<string> { "\\OUTLOOK.EXE", "\\olk.exe", "\\HxOutlook.exe", "\\HxMail", "\\thunderbird.exe", "\\ms-teams.exe", "\\Teams.exe", "\\slack.exe", "\\Discord.exe", "\\Telegram.exe", "\\WhatsApp", "\\Signal.exe", "\\Messenger", "\\Zoom.exe", "\\Mailspring" };
        // Unowned same-process windows a menu or flyout may open in.
        static readonly Regex PopupClass = new Regex(@"^#32768$|popup|flyout|menu|dropdown", RegexOptions.IgnoreCase);
        // The only file open-notepad opens: the proof's own scratch file (lib/hand.js names it hand-proof-<yyyymmdd-hhmmss>.txt).
        static readonly Regex ProofName = new Regex(@"^hand-proof-[0-9][0-9-]*\.txt$", RegexOptions.IgnoreCase);
        static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        // -------- threads + plumbing
        static Stream stdout;
        static readonly BlockingCollection<string> outQ = new BlockingCollection<string>();
        static Thread writerThread, inputThread, commandThread;
        static readonly BlockingCollection<Dictionary<string, object>> cmdQ = new BlockingCollection<Dictionary<string, object>>();
        static readonly ConcurrentQueue<Action> inputQ = new ConcurrentQueue<Action>();
        static IntPtr msgHwnd, indicatorHwnd, kbHook, msHook;
        static readonly ManualResetEvent inputReady = new ManualResetEvent(false);
        const uint WM_APP_RUN = N.WM_APP + 1, WM_APP_TOUCH = N.WM_APP + 2;
        const int HK_STOP = 1, HK_STOP_ALIAS = 2, HK_GRANT = 3, HK_TEST = 10;
        // Delegates held in statics so the GC never collects a callback Windows still holds.
        static readonly N.WndProc wndProc = WndProcFn;
        static readonly N.HookProc kbProc = KbHook, msProc = MsHook;

        static long Now() { return (long)(DateTime.UtcNow - Epoch).TotalMilliseconds; }
        static void Log(string s) { try { Console.Error.WriteLine("[hand] " + s); } catch { } }

        // -------- param helpers (also used by Policy)
        public static object Get(Dictionary<string, object> d, string k) { object v; return d != null && d.TryGetValue(k, out v) ? v : null; }
        public static Dictionary<string, object> D(Dictionary<string, object> d, string k) { return Get(d, k) as Dictionary<string, object>; }
        public static string S(Dictionary<string, object> d, string k) { object v = Get(d, k); return v == null ? null : (v as string ?? Convert.ToString(v, CultureInfo.InvariantCulture)); }
        public static long L(Dictionary<string, object> d, string k, long def)
        {
            object v = Get(d, k);
            if (v is long) return (long)v;
            if (v is double) return (long)(double)v;
            long r; if (v is string && long.TryParse((string)v, NumberStyles.Integer, CultureInfo.InvariantCulture, out r)) return r;
            return def;
        }
        static bool B(Dictionary<string, object> d, string k, bool def) { object v = Get(d, k); return v is bool ? (bool)v : def; }
        static bool Has(Dictionary<string, object> d, string k) { return Get(d, k) != null; }

        static J Ok() { return new J().Set("ok", true).Set("status", "done").Set("reason", null); }
        static HandFail Refuse(string reason) { return new HandFail("refused", reason); }
        static string Clip(string s, int n) { if (s == null) return null; return s.Length <= n ? s : s.Substring(0, n) + "…"; }
        static string NormNl(string s) { return s == null ? null : s.Replace("\r\n", "\n").Replace('\r', '\n'); }

        /* ------------------------------------------------------- Main -- */

        static int Main(string[] args)
        {
            // Before ANY window or GDI call: every coordinate this exe reads or
            // writes is a physical pixel on the virtual desktop.
            try { dpiAwareSet = N.SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { dpiAwareSet = false; }
            for (int i = 0; i + 1 < args.Length; i++)
            {
                if (args[i] == "--policy") policyPath = args[++i];
                else if (args[i] == "--shots") shotsDir = args[++i];
                else if (args[i] == "--scratch") scratchDir = args[++i];
            }
            // The proof's files live in ~\scratch (lib/hand.js scratchDir = os.homedir()/scratch);
            // --scratch overrides it, the same way --shots names the screenshot folder.
            if (string.IsNullOrEmpty(scratchDir)) scratchDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "scratch");
            stdout = Console.OpenStandardOutput();
            // stderr as UTF-8 too: lib/hand.js decodes it as utf8 and logs it.
            Console.SetError(new StreamWriter(Console.OpenStandardError(), new UTF8Encoding(false)) { AutoFlush = true });
            writerThread = new Thread(WriterLoop) { IsBackground = true, Name = "hand-out" };
            writerThread.Start();
            AppDomain.CurrentDomain.UnhandledException += delegate(object sender, UnhandledExceptionEventArgs ue)
            {
                Log("unhandled: " + ue.ExceptionObject);
                try { ReleaseAll(); } catch { }
            };

            ReadToken();
            policy = Policy.Load(policyPath, out policyError);
            if (policy == null) Log("policy not loaded: " + policyError);
            if (!elevated) Log("NOT ELEVATED (IL " + il + ") — arming would cap the full tier to read+click");

            inputThread = new Thread(InputLoop) { IsBackground = true, Name = "hand-input" };
            inputThread.SetApartmentState(ApartmentState.STA);
            inputThread.Start();
            if (!inputReady.WaitOne(5000) || msgHwnd == IntPtr.Zero) Log("input thread did not come up — hotkeys and hooks unavailable");

            commandThread = new Thread(CommandLoop) { IsBackground = true, Name = "hand-cmd" };
            commandThread.SetApartmentState(ApartmentState.MTA);
            commandThread.Start();

            Desk desk = CheckDesktop();
            Emit(new J().Set("ev", "ready").Set("il", il).Set("elevated", elevated).Set("desktop", desk.Name)
                .Set("pid", Process.GetCurrentProcess().Id).Set("policyLoaded", policy != null).Set("policyError", policyError));

            var stdin = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
            string line;
            while ((line = stdin.ReadLine()) != null)
            {
                if (line.Trim().Length == 0) continue;
                try { OnLine(line); }
                catch (Exception ex) { Log("line failed: " + ex.Message); }
            }
            Shutdown();
            return 0;
        }

        // stdin EOF: release every key/button, hooks off, hotkeys off, indicator off, exit 0.
        static void Shutdown()
        {
            bool wasArmed = armed;
            StopNow("eof");
            try { RunOnInput(DisarmOnInput); } catch (Exception e) { Log("shutdown disarm: " + e.Message); }
            if (wasArmed) Emit(new J().Set("ev", "state").Set("armed", false).Set("indicator", "off"));
            outQ.CompleteAdding();
            writerThread.Join(3000);
            Environment.Exit(0);
        }

        static void WriterLoop()
        {
            var enc = new UTF8Encoding(false);
            foreach (string s in outQ.GetConsumingEnumerable())
            {
                try { byte[] b = enc.GetBytes(s + "\n"); stdout.Write(b, 0, b.Length); stdout.Flush(); }
                catch (Exception e) { Log("stdout write failed: " + e.Message); }
            }
        }

        static void Emit(J o) { try { outQ.Add(Json.Write(o)); } catch (InvalidOperationException) { } }

        static J Reply(object id, J body)
        {
            var r = new J().Set("id", id);
            foreach (var kv in body.Items) r.Set(kv.Key, kv.Value);
            return r;
        }

        static J FailRow(HandFail f)
        {
            var r = new J().Set("ok", false).Set("status", f.Status).Set("reason", f.Reason);
            if (f.Extra != null) foreach (var kv in f.Extra.Items) r.Set(kv.Key, kv.Value);
            return r;
        }

        static J Safe(Func<J> f, string cmd)
        {
            try { return f(); }
            catch (HandFail hf) { return FailRow(hf); }
            catch (Exception e) { Log(cmd + " threw: " + e); return new J().Set("ok", false).Set("status", "error").Set("reason", cmd + " threw: " + e.Message); }
        }

        /* --------------------------------------------------- dispatch -- */

        static readonly HashSet<string> Queued = new HashSet<string> { "foreground", "screenshot", "tree", "probe-foreground", "act", "open-notepad", "close-own-tab", "read-text", "notepad-tabs", "close-leftover" };

        static void OnLine(string line)
        {
            Dictionary<string, object> req;
            try { req = Json.Parse(line) as Dictionary<string, object>; }
            catch (Exception e) { Emit(new J().Set("id", null).Set("ok", false).Set("status", "error").Set("reason", "bad json: " + e.Message)); return; }
            if (req == null) { Emit(new J().Set("id", null).Set("ok", false).Set("status", "error").Set("reason", "bad json: not an object")); return; }
            object id = Get(req, "id");
            string cmd = S(req, "cmd") ?? "";
            // Answered on this thread, whatever the command thread is doing:
            // a stop is never queued behind an act.
            if (cmd == "selfcheck") { Emit(Reply(id, Safe(CmdSelfcheck, cmd))); return; }
            if (cmd == "release" || cmd == "disarm") { Emit(Reply(id, Safe(CmdRelease, cmd))); return; }
            if (cmd == "arm") { Emit(Reply(id, Safe(CmdArm, cmd))); return; }
            if (!Queued.Contains(cmd)) { Emit(Reply(id, new J().Set("ok", false).Set("status", "error").Set("reason", "unknown cmd " + cmd))); return; }
            if (Interlocked.CompareExchange(ref busy, 1, 0) != 0)
            {
                Emit(Reply(id, new J().Set("ok", false).Set("status", "busy").Set("reason", "busy: hand held by " + (busyWith ?? "another command"))));
                return;
            }
            busyWith = cmd + " " + Convert.ToString(id, CultureInfo.InvariantCulture);
            cmdQ.Add(req);
        }

        static void CommandLoop()
        {
            foreach (var req in cmdQ.GetConsumingEnumerable())
            {
                object id = Get(req, "id");
                string cmd = S(req, "cmd");
                var p = req;
                J body = null;
                try { body = Safe(delegate { return RunQueued(cmd, p); }, cmd); }
                finally
                {
                    inFlight = false; currentStep = -1;
                    // Whatever path ended the command (a throw mid-chord included),
                    // nothing the hand pressed stays down behind it.
                    bool held; lock (inputLock) held = heldKeys.Count > 0 || heldLeft;
                    if (held)
                    {
                        var rel = ReleaseAll();
                        Log(cmd + " ended holding " + string.Join(",", rel) + " — released");
                        if (body != null) body.Set("releasedAfter", rel);
                    }
                }
                Emit(Reply(id, body));
                busyWith = null;
                Interlocked.Exchange(ref busy, 0);
            }
        }

        static J RunQueued(string cmd, Dictionary<string, object> p)
        {
            // The stop generation is read BEFORE the armed check: every stop
            // path drops `armed` and then bumps the generation, so a stop that
            // lands anywhere from here on is seen by Live(gen) at every send.
            int gen = Volatile.Read(ref stopGen);
            // Every command first checks the input desktop and the session lock.
            Desk d = CheckDesktop();
            if (d.Reason != null) return new J().Set("ok", false).Set("status", "locked").Set("reason", d.Reason).Set("desktop", d.Name);
            if (!armed) throw Refuse("not armed");
            switch (cmd)
            {
                case "foreground": return CmdForeground();
                case "screenshot": return CmdScreenshot(p);
                case "tree": return CmdTree(p);
                case "probe-foreground": return CmdProbe(gen, p);
                case "act": return CmdAct(gen, p);
                case "open-notepad": return CmdOpenNotepad(gen, p);
                case "close-own-tab": return CmdCloseOwnTab(gen, p);
                case "read-text": return CmdReadText(p);
                case "notepad-tabs": return CmdNotepadTabs();
                case "close-leftover": return CmdCloseLeftover(gen, p);
            }
            throw new HandFail("error", "unknown cmd " + cmd);
        }

        /* ------------------------------------------------- token + desk -- */

        // The hand reports what it IS, not what the bridge hoped: elevation is a
        // run-time property of whichever supervisor won, never a guarantee.
        static void ReadToken()
        {
            IntPtr tok;
            if (!N.OpenProcessToken(N.GetCurrentProcess(), 0x0008 /*TOKEN_QUERY*/, out tok)) { Log("OpenProcessToken failed " + Marshal.GetLastWin32Error()); return; }
            IntPtr buf = Marshal.AllocHGlobal(256);
            try
            {
                int ret;
                if (N.GetTokenInformation(tok, 18 /*TokenElevationType*/, buf, 4, out ret))
                {
                    int t = Marshal.ReadInt32(buf);
                    elevationType = t == 2 ? "full" : t == 3 ? "limited" : t == 1 ? "default" : ("unknown(" + t + ")");
                }
                if (N.GetTokenInformation(tok, 20 /*TokenElevation*/, buf, 4, out ret)) elevated = Marshal.ReadInt32(buf) != 0;
                string l = TokenIl(tok);
                if (l != null) il = l;
            }
            finally { Marshal.FreeHGlobal(buf); N.CloseHandle(tok); }
        }

        // A token's integrity level by its mandatory-label RID; null when unreadable.
        // One ladder for the hand's own token (ReadToken) and a Notepad's (ProcessIl).
        static string TokenIl(IntPtr tok)
        {
            IntPtr buf = Marshal.AllocHGlobal(256);
            try
            {
                int ret;
                if (!N.GetTokenInformation(tok, 25 /*TokenIntegrityLevel*/, buf, 256, out ret)) return null;
                IntPtr sid = Marshal.ReadIntPtr(buf);   // TOKEN_MANDATORY_LABEL.Label.Sid
                int count = Marshal.ReadByte(N.GetSidSubAuthorityCount(sid));
                if (count < 1) return null;
                uint rid = (uint)Marshal.ReadInt32(N.GetSidSubAuthority(sid, (uint)(count - 1)));
                return rid < 0x1000 ? "Untrusted" : rid < 0x2000 ? "Low" : rid < 0x2100 ? "Medium" : rid < 0x3000 ? "MediumPlus" : rid < 0x4000 ? "High" : rid < 0x5000 ? "System" : "Protected";
            }
            finally { Marshal.FreeHGlobal(buf); }
        }

        static readonly string[] ConnectNames = { "Active", "Connected", "ConnectQuery", "Shadow", "Disconnected", "Idle", "Listen", "Reset", "Down", "Init" };

        // Never act blind: a locked session or a non-Default input desktop (UAC,
        // lock screen, Ctrl+Alt+Del) answers `locked` and nothing moves.
        static Desk CheckDesktop()
        {
            var d = new Desk();
            IntPtr buf; int bytes;
            if (N.WTSQuerySessionInformation(IntPtr.Zero, -1, 8 /*WTSConnectState*/, out buf, out bytes))
            {
                int st = Marshal.ReadInt32(buf); N.WTSFreeMemory(buf);
                d.Connect = st >= 0 && st < ConnectNames.Length ? ConnectNames[st] : ("state" + st);
                if (st != 0) d.Locked = true;
            }
            // WTSINFOEXW: Level(4), then the LEVEL1 union, which holds LARGE_INTEGERs
            // and so starts 8-aligned at offset 8: SessionId(8) SessionState(12)
            // SessionFlags(16). The SessionId must be ours or the layout is not
            // trusted. SessionFlags 0 = WTS_SESSIONSTATE_LOCK (Windows 8+; the
            // value was inverted only on 7/2008 R2).
            if (N.WTSQuerySessionInformation(IntPtr.Zero, -1, 25 /*WTSSessionInfoEx*/, out buf, out bytes))
            {
                if (bytes >= 20 && Marshal.ReadInt32(buf, 0) == 1 && Marshal.ReadInt32(buf, 8) == Process.GetCurrentProcess().SessionId)
                {
                    int flags = Marshal.ReadInt32(buf, 16);
                    d.Flags = flags == 0 ? "locked" : flags == 1 ? "unlocked" : "unknown";
                    if (flags == 0) d.Locked = true;
                }
                N.WTSFreeMemory(buf);
            }
            IntPtr desk = N.OpenInputDesktop(0, false, 0x0001 /*DESKTOP_READOBJECTS*/);
            if (desk != IntPtr.Zero)
            {
                var sb = new StringBuilder(256); int needed;
                if (N.GetUserObjectInformation(desk, 2 /*UOI_NAME*/, sb, sb.Capacity * 2, out needed)) d.Name = sb.ToString();
                N.CloseDesktop(desk);
            }
            if (d.Locked) d.Reason = "locked";
            else if (d.Name == null || !string.Equals(d.Name, "Default", StringComparison.OrdinalIgnoreCase)) d.Reason = "secure desktop — needs your click";
            return d;
        }

        static List<Mon> Monitors()
        {
            var list = new List<Mon>();
            N.MonitorEnumProc cb = delegate(IntPtr hMon, IntPtr hdc, ref N.RECT rc, IntPtr lp)
            {
                var mi = new N.MONITORINFOEX(); mi.cbSize = Marshal.SizeOf(typeof(N.MONITORINFOEX));
                if (!N.GetMonitorInfo(hMon, ref mi)) return true;
                uint dx = 0, dy = 0;
                try { N.GetDpiForMonitor(hMon, 0 /*MDT_EFFECTIVE_DPI*/, out dx, out dy); } catch { }
                var mon = new Mon { Device = mi.szDevice, L = mi.rcMonitor.Left, T = mi.rcMonitor.Top, W = mi.rcMonitor.Right - mi.rcMonitor.Left, H = mi.rcMonitor.Bottom - mi.rcMonitor.Top, Dpi = dx, Primary = (mi.dwFlags & 1) != 0 };
                var mm = Regex.Match(mi.szDevice ?? "", @"(\d+)$");
                mon.Index = mm.Success ? int.Parse(mm.Groups[1].Value, CultureInfo.InvariantCulture) : 0;
                list.Add(mon);
                return true;
            };
            N.EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, cb, IntPtr.Zero);
            list.Sort(delegate(Mon a, Mon b) { return a.Index.CompareTo(b.Index); });
            for (int i = 0; i < list.Count; i++) if (list[i].Index == 0) list[i].Index = i + 1;
            return list;
        }

        static List<J> MonitorsJson(List<Mon> mons)
        {
            var r = new List<J>();
            foreach (var m in mons)
                r.Add(new J().Set("index", m.Index).Set("left", m.L).Set("top", m.T).Set("width", m.W).Set("height", m.H)
                    .Set("dpi", m.Dpi).Set("primary", m.Primary).Set("device", (m.Device ?? "").Replace("\\\\.\\", "")));
            return r;
        }

        static J VirtualJson()
        {
            return new J().Set("left", N.GetSystemMetrics(76)).Set("top", N.GetSystemMetrics(77))
                .Set("width", N.GetSystemMetrics(78)).Set("height", N.GetSystemMetrics(79));
        }

        static uint SpiLockTimeout() { uint v = 0; N.SystemParametersInfo(0x2000 /*SPI_GETFOREGROUNDLOCKTIMEOUT*/, 0, ref v, 0); return v; }
        static long IdleMs()
        {
            var li = new N.LASTINPUTINFO(); li.cbSize = (uint)Marshal.SizeOf(typeof(N.LASTINPUTINFO));
            if (!N.GetLastInputInfo(ref li)) return -1;
            return unchecked((uint)Environment.TickCount - li.dwTime);
        }
        static bool DpiAware()
        {
            try { return N.AreDpiAwarenessContextsEqual(N.GetThreadDpiAwarenessContext(), new IntPtr(-4)); } catch { return false; }
        }

        /* ------------------------------------------------ windows + tier -- */

        static string ImagePath(uint pid)
        {
            IntPtr h = N.OpenProcess(0x1000 /*PROCESS_QUERY_LIMITED_INFORMATION*/, false, pid);
            if (h == IntPtr.Zero) return null;
            try { var sb = new StringBuilder(1024); int size = sb.Capacity; return N.QueryFullProcessImageName(h, 0, sb, ref size) ? sb.ToString() : null; }
            finally { N.CloseHandle(h); }
        }

        // A process's creation time as a FILETIME (100-ns ticks since 1601 UTC),
        // sent as a DECIMAL STRING: a JSON number loses precision past 2^53. With
        // the pid it names one process for its whole life: a reused pid has a
        // different start. Null when unreadable, and null never matches anything.
        static string ProcessStart(uint pid)
        {
            if (pid == 0) return null;
            IntPtr h = N.OpenProcess(0x1000 /*PROCESS_QUERY_LIMITED_INFORMATION*/, false, pid);
            if (h == IntPtr.Zero) return null;
            try
            {
                long created, exited, kernel, user;
                if (!N.GetProcessTimes(h, out created, out exited, out kernel, out user) || created <= 0) return null;
                return created.ToString(CultureInfo.InvariantCulture);
            }
            finally { N.CloseHandle(h); }
        }

        // A process's integrity level ("High" for the Watcher's own elevated
        // Notepad, "Medium" for Lenny's); null when unreadable.
        static string ProcessIl(uint pid)
        {
            if (pid == 0) return null;
            IntPtr h = N.OpenProcess(0x1000 /*PROCESS_QUERY_LIMITED_INFORMATION*/, false, pid);
            if (h == IntPtr.Zero) return null;
            IntPtr tok = IntPtr.Zero;
            try { return N.OpenProcessToken(h, 0x0008 /*TOKEN_QUERY*/, out tok) ? TokenIl(tok) : null; }
            finally { if (tok != IntPtr.Zero) N.CloseHandle(tok); N.CloseHandle(h); }
        }

        static string Title(IntPtr h) { var sb = new StringBuilder(512); N.GetWindowText(h, sb, sb.Capacity); return sb.ToString(); }
        static string ClassOf(IntPtr h) { var sb = new StringBuilder(256); N.GetClassName(h, sb, sb.Capacity); return sb.ToString(); }
        static IntPtr Root(IntPtr h) { IntPtr r = N.GetAncestor(h, N.GA_ROOT); return r == IntPtr.Zero ? h : r; }

        static bool PathHit(string image, List<string> paths)
        {
            if (image == null) return false;
            foreach (var p in paths) if (image.IndexOf(p, StringComparison.OrdinalIgnoreCase) >= 0) return true;
            return false;
        }

        // Tier is keyed by the owning process's IMAGE PATH, never the window
        // class: Claude, ChatGPT and Wispr all share Chrome_WidgetWin_1.
        static string TierOf(string image, string title)
        {
            if (policy == null) return "unknown";
            if (PathHit(image, policy.ExclPaths)) return "excluded";
            if (title != null) foreach (var k in policy.ExclTitles) if (title.IndexOf(k, StringComparison.OrdinalIgnoreCase) >= 0) return "excluded";
            if (image == null) return "unknown";   // an unreadable image is a protected process — never acted on
            if (PathHit(image, policy.ReadPaths)) return "read";
            if (PathHit(image, policy.ClickPaths)) return "click";
            return "full";
        }

        static Win Describe(IntPtr hwnd)
        {
            var w = new Win { Hwnd = hwnd };
            uint pid; N.GetWindowThreadProcessId(hwnd, out pid); w.Pid = pid;
            w.Image = pid == 0 ? null : ImagePath(pid);
            w.Exe = w.Image == null ? null : Path.GetFileName(w.Image);
            w.Title = Title(hwnd); w.Class = ClassOf(hwnd);
            w.Tier = TierOf(w.Image, w.Title);
            return w;
        }

        static J WinJson(Win w, bool withClass)
        {
            var j = new J().Set("hwnd", w.Hwnd.ToInt64()).Set("pid", w.Pid).Set("exe", w.Exe)
                .Set("title", w.Tier == "excluded" ? null : w.Title).Set("tier", w.Tier);
            if (withClass) j.Set("className", w.Class);
            return j;
        }

        static List<IntPtr> TopWindows(Func<IntPtr, bool> keep)
        {
            var r = new List<IntPtr>();
            N.EnumWindowsProc cb = delegate(IntPtr hw, IntPtr lp) { if (N.IsWindowVisible(hw) && keep(hw)) r.Add(hw); return true; };
            N.EnumWindows(cb, IntPtr.Zero);
            return r;
        }

        static bool IsNotepad(Win w) { return w.Image != null && w.Image.EndsWith("\\notepad.exe", StringComparison.OrdinalIgnoreCase); }
        static bool IsMailChat(Win w) { return PathHit(w.Image, MailChatImages); }

        // A terminal's own image is WindowsTerminal / OpenConsole / conhost, never
        // claude.exe, and Claude Code retitles its tab ("✳ <task>"), so a live
        // agent is found by walking the processes the window hosts. Returns what
        // it found, or null. The title regex stays as an extra signal only.
        static string AgentInTree(uint ownerPid)
        {
            var parentOf = new Dictionary<uint, uint>(); var exeOf = new Dictionary<uint, string>();
            IntPtr snap = N.CreateToolhelp32Snapshot(N.TH32CS_SNAPPROCESS, 0);
            if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return "process list unreadable — treated as an agent's window";
            try
            {
                var pe = new N.PROCESSENTRY32(); pe.dwSize = (uint)Marshal.SizeOf(typeof(N.PROCESSENTRY32));
                for (bool more = N.Process32First(snap, ref pe); more; more = N.Process32Next(snap, ref pe))
                { parentOf[pe.th32ProcessID] = pe.th32ParentProcessID; exeOf[pe.th32ProcessID] = pe.szExeFile ?? ""; }
            }
            finally { N.CloseHandle(snap); }
            var kids = new Dictionary<uint, List<uint>>();
            foreach (var kv in parentOf)
            {
                if (kv.Key == kv.Value || kv.Key == 0) continue;
                List<uint> l; if (!kids.TryGetValue(kv.Value, out l)) kids[kv.Value] = l = new List<uint>();
                l.Add(kv.Key);
            }
            var roots = new List<uint> { ownerPid };
            // A classic console can report conhost/OpenConsole as its owner; the
            // program it serves is that host's PARENT (claude.exe run straight in a console).
            string own, ownExe = exeOf.TryGetValue(ownerPid, out own) ? own : "";
            uint pp;
            if (Regex.IsMatch(ownExe, @"^(conhost|OpenConsole)\.exe$", RegexOptions.IgnoreCase) && parentOf.TryGetValue(ownerPid, out pp) && pp != 0) roots.Add(pp);
            var seen = new HashSet<uint>(); var q = new Queue<uint>(roots);
            while (q.Count > 0 && seen.Count < 4096)
            {
                uint x = q.Dequeue();
                if (!seen.Add(x)) continue;
                string e;
                if (x != ownerPid && exeOf.TryGetValue(x, out e))
                {
                    if (AgentExe.IsMatch(e)) return e + " (pid " + x + ")";
                    if (ScriptHost.IsMatch(e))
                    {
                        string cl = CommandLine(x);
                        if (cl != null && AgentCmd.IsMatch(cl)) return e + " running \"" + Clip(cl, 80) + "\" (pid " + x + ")";
                    }
                }
                List<uint> ch; if (kids.TryGetValue(x, out ch)) foreach (var y in ch) q.Enqueue(y);
            }
            return null;
        }

        // ProcessCommandLineInformation (60): a UNICODE_STRING then its text, read
        // with PROCESS_QUERY_LIMITED_INFORMATION only. Null when unreadable.
        static string CommandLine(uint pid)
        {
            IntPtr h = N.OpenProcess(0x1000, false, pid);
            if (h == IntPtr.Zero) return null;
            IntPtr buf = IntPtr.Zero;
            try
            {
                int need; N.NtQueryInformationProcess(h, 60, IntPtr.Zero, 0, out need);
                if (need <= 0 || need > (1 << 20)) return null;
                buf = Marshal.AllocHGlobal(need);
                if (N.NtQueryInformationProcess(h, 60, buf, need, out need) != 0) return null;
                int len = (ushort)Marshal.ReadInt16(buf, 0);
                IntPtr s = Marshal.ReadIntPtr(buf, IntPtr.Size);   // UNICODE_STRING.Buffer, after Length+MaximumLength+padding
                return s == IntPtr.Zero || len == 0 ? "" : Marshal.PtrToStringUni(s, len / 2);
            }
            catch { return null; }
            finally { if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf); N.CloseHandle(h); }
        }

        // An ownTabs entry is trusted by every Notepad act rule, so it must still
        // be the window, in the same process, that open-notepad recorded. Dropped
        // when the window is gone, or the window's pid or that process's start
        // time no longer match (a null on either side never matches: a Notepad
        // that closed and a new one that reused its pid or hwnd is not the hand's).
        // Returns what it dropped and why, for a caller that names it.
        static List<KeyValuePair<OwnTab, string>> PruneOwnTabs()
        {
            var dropped = new List<KeyValuePair<OwnTab, string>>();
            lock (ownTabs)
            {
                for (int i = ownTabs.Count - 1; i >= 0; i--)
                {
                    var t = ownTabs[i];
                    string why = null;
                    if (!N.IsWindow(t.Hwnd)) why = "window gone";
                    else
                    {
                        uint wp; N.GetWindowThreadProcessId(t.Hwnd, out wp);
                        string start = wp == t.Pid ? ProcessStart(t.Pid) : null;
                        if (wp != t.Pid || start == null || t.PidStart == null || start != t.PidStart) why = "pid/start differ";
                    }
                    if (why == null) continue;
                    ownTabs.RemoveAt(i);
                    dropped.Add(new KeyValuePair<OwnTab, string>(t, why));
                    Log("ownTabs: dropped " + t.TabName + " (" + why + ")");
                }
            }
            return dropped;
        }

        static OwnTab OwnTabIn(IntPtr root)
        {
            PruneOwnTabs();
            lock (ownTabs) foreach (var t in ownTabs) if (t.Hwnd == root) return t;
            return null;
        }
        static List<OwnTab> OwnTabsIn(IntPtr root)
        {
            PruneOwnTabs();
            var r = new List<OwnTab>();
            lock (ownTabs) foreach (var t in ownTabs) if (t.Hwnd == root) r.Add(t);
            return r;
        }
        // "hand-proof-x.txt - Notepad" or "*hand-proof-x.txt - Notepad": is the ACTIVE tab one of the hand's?
        // SameTabName, not a bare StartsWith: "hand-proof-x.txt2 - Notepad" is not "hand-proof-x.txt".
        static OwnTab ActiveOwnTab(IntPtr root, string title)
        {
            foreach (var o in OwnTabsIn(root)) if (SameTabName(o.TabName, title ?? "")) return o;
            return null;
        }

        /* ---------------------------------------------------- input thread -- */

        static void InputLoop()
        {
            try
            {
                IntPtr inst = N.GetModuleHandle(null);
                var wc = new N.WNDCLASSEX();
                wc.cbSize = (uint)Marshal.SizeOf(typeof(N.WNDCLASSEX));
                wc.lpfnWndProc = wndProc; wc.hInstance = inst; wc.lpszClassName = "MothershipHandMsg";
                N.RegisterClassEx(ref wc);
                var wc2 = new N.WNDCLASSEX();
                wc2.cbSize = (uint)Marshal.SizeOf(typeof(N.WNDCLASSEX));
                wc2.lpfnWndProc = wndProc; wc2.hInstance = inst; wc2.lpszClassName = "MothershipHandIndicator";
                N.RegisterClassEx(ref wc2);
                // HWND_MESSAGE (-3): a message-only window — never shown, never in Alt+Tab.
                msgHwnd = N.CreateWindowEx(0, "MothershipHandMsg", "", 0, 0, 0, 0, 0, new IntPtr(-3), IntPtr.Zero, inst, IntPtr.Zero);
            }
            catch (Exception e) { Log("input thread setup failed: " + e.Message); }
            inputReady.Set();
            if (msgHwnd == IntPtr.Zero) return;
            N.MSG m;
            while (N.GetMessage(out m, IntPtr.Zero, 0, 0) > 0) { N.TranslateMessage(ref m); N.DispatchMessage(ref m); }
        }

        // Run a delegate on the input thread and wait for it (hotkeys and hooks
        // belong to the thread that registers them).
        static void RunOnInput(Action a)
        {
            if (Thread.CurrentThread == inputThread) { a(); return; }
            if (msgHwnd == IntPtr.Zero) throw new HandFail("error", "input thread not running");
            var done = new ManualResetEvent(false); Exception err = null;
            inputQ.Enqueue(delegate { try { a(); } catch (Exception e) { err = e; } finally { done.Set(); } });
            N.PostMessage(msgHwnd, WM_APP_RUN, IntPtr.Zero, IntPtr.Zero);
            if (!done.WaitOne(5000)) throw new HandFail("error", "input thread did not answer in 5 s");
            if (err != null) { if (err is HandFail) throw (HandFail)err; throw new HandFail("error", err.Message); }
        }

        static IntPtr WndProcFn(IntPtr h, uint msg, IntPtr w, IntPtr l)
        {
            if (h == indicatorHwnd && indicatorHwnd != IntPtr.Zero)
            {
                if (msg == N.WM_NCHITTEST) return new IntPtr(-1);          // HTTRANSPARENT: clicks fall through
                if (msg == N.WM_MOUSEACTIVATE) return new IntPtr(3);       // MA_NOACTIVATE: never takes focus
                if (msg == N.WM_ERASEBKGND) return new IntPtr(1);
                if (msg == N.WM_PAINT) { PaintIndicator(h); return IntPtr.Zero; }
            }
            if (h == msgHwnd && msgHwnd != IntPtr.Zero)
            {
                if (msg == WM_APP_RUN) { Action a; while (inputQ.TryDequeue(out a)) a(); return IntPtr.Zero; }
                if (msg == WM_APP_TOUCH)
                {
                    ReleaseAll();
                    Emit(new J().Set("ev", "stopped").Set("by", "human-touch").Set("step", StepOrNull((int)w.ToInt64())).Set("at", Now()));
                    return IntPtr.Zero;
                }
                if (msg == N.WM_HOTKEY)
                {
                    if (!armed) return IntPtr.Zero;   // selfcheck's test registration, or a race with disarm
                    int id = (int)w.ToInt64();
                    if (id == HK_STOP || id == HK_STOP_ALIAS) OnStopKey();
                    else if (id == HK_GRANT) { Interlocked.Exchange(ref grantAt, Now()); Emit(new J().Set("ev", "grant").Set("at", Now())); }
                    return IntPtr.Zero;
                }
            }
            return N.DefWindowProc(h, msg, w, l);
        }

        static object StepOrNull(int s) { return s < 0 ? null : (object)s; }

        // Stop key: halt at once, release everything held, then disarm (hotkeys,
        // hooks and indicator off). Arming again is Lenny's tap, not ours.
        static void OnStopKey()
        {
            int step = currentStep;
            lastStopBy = "stop-key";
            armed = false;                        // before the bump: see RunQueued
            Interlocked.Increment(ref stopGen);
            ReleaseAll();
            DisarmOnInput();
            Emit(new J().Set("ev", "stopped").Set("by", "stop-key").Set("step", StepOrNull(step)).Set("at", Now()));
            Emit(new J().Set("ev", "state").Set("armed", false).Set("indicator", "off"));
        }

        // Any stop path from outside the input thread (release, disarm, EOF).
        // Each of them disarms, so `armed` drops first and the bump follows.
        static void StopNow(string by)
        {
            int step = currentStep;
            lastStopBy = by;
            armed = false;
            Interlocked.Increment(ref stopGen);
            ReleaseAll();
            Emit(new J().Set("ev", "stopped").Set("by", by).Set("step", StepOrNull(step)).Set("at", Now()));
        }

        // Human-touch yield. Injected events (the hand's own, Wispr's dictation)
        // are ignored; so are the stop/grant keys mid-chord (IsHotkeyKey). Anything
        // else pauses an in-flight act at once; the hand stays armed (a pause,
        // not a disarm — PROTOCOL.md "Human-touch yield"). The hook only flips
        // state and posts — SendInput inside an LL hook would re-enter it.
        static void HumanTouch()
        {
            if (!armed || !inFlight || touchStopped) return;
            touchStopped = true;
            lastStopBy = "human-touch";
            int step = currentStep;
            Interlocked.Increment(ref stopGen);
            N.PostMessage(msgHwnd, WM_APP_TOUCH, new IntPtr(step), IntPtr.Zero);
        }

        static IntPtr KbHook(int code, IntPtr w, IntPtr l)
        {
            if (code >= 0)
            {
                try
                {
                    int vk = Marshal.ReadInt32(l, 0), flags = Marshal.ReadInt32(l, 8), msg = (int)w.ToInt64();
                    bool down = msg == 0x100 || msg == 0x104;   // WM_KEYDOWN / WM_SYSKEYDOWN; a key-up never counts twice
                    if ((flags & 0x10 /*LLKHF_INJECTED*/) == 0 && down && !IsHotkeyKey(vk)) HumanTouch();
                }
                catch { }
            }
            return N.CallNextHookEx(IntPtr.Zero, code, w, l);
        }

        static IntPtr MsHook(int code, IntPtr w, IntPtr l)
        {
            if (code >= 0)
            {
                try
                {
                    int flags = Marshal.ReadInt32(l, 12);   // MSLLHOOKSTRUCT: pt(8) mouseData(4) flags(4)
                    if ((flags & 0x1 /*LLMHF_INJECTED*/) == 0) HumanTouch();
                }
                catch { }
            }
            return N.CallNextHookEx(IntPtr.Zero, code, w, l);
        }

        static bool ModsDown(uint mods)
        {
            if ((mods & N.MOD_CONTROL) != 0 && (N.GetAsyncKeyState(0x11) & 0x8000) == 0) return false;
            if ((mods & N.MOD_ALT) != 0 && (N.GetAsyncKeyState(0x12) & 0x8000) == 0) return false;
            if ((mods & N.MOD_SHIFT) != 0 && (N.GetAsyncKeyState(0x10) & 0x8000) == 0) return false;
            if ((mods & N.MOD_WIN) != 0 && (N.GetAsyncKeyState(0x5B) & 0x8000) == 0 && (N.GetAsyncKeyState(0x5C) & 0x8000) == 0) return false;
            return true;
        }

        static uint ModOf(int vk)
        {
            if (vk == 0x11 || vk == 0xA2 || vk == 0xA3) return N.MOD_CONTROL;
            if (vk == 0x12 || vk == 0xA4 || vk == 0xA5) return N.MOD_ALT;
            if (vk == 0x10 || vk == 0xA0 || vk == 0xA1) return N.MOD_SHIFT;
            if (vk == 0x5B || vk == 0x5C) return N.MOD_WIN;
            return 0;
        }

        // A stop/grant chord in progress is not a touch: a modifier counts as part
        // of the chord only while the REST of that hotkey's modifiers are already
        // down (a bare Ctrl or Alt — Alt opens Notepad's menu bar — is a touch),
        // and the key itself only with all its modifiers down. The LL hook runs
        // before the async key state takes this event, so "down" is the others.
        static bool IsHotkeyKey(int vk)
        {
            var p = policy;
            if (p == null) return false;
            uint m = ModOf(vk);
            if (m != 0)
            {
                foreach (var k in new[] { p.Stop, p.Grant })
                {
                    uint rest = k.Mods & ~m;
                    if ((k.Mods & m) != 0 && rest != 0 && ModsDown(rest)) return true;
                }
                return false;
            }
            if ((vk == p.Stop.Vk || (NeedsBreakAlias(p.Stop) && vk == 0x03)) && ModsDown(p.Stop.Mods)) return true;
            if (vk == p.Grant.Vk && ModsDown(p.Grant.Mods)) return true;
            return false;
        }

        // Ctrl+Pause reaches Windows as VK_CANCEL (Break), not VK_PAUSE, so a
        // Ctrl-chorded Pause stop key is registered under BOTH codes; arming
        // needs both, or the key Lenny chose might never fire.
        static bool NeedsBreakAlias(HotKey k) { return k.Vk == 0x13 && (k.Mods & N.MOD_CONTROL) != 0; }

        static int TryRegister(int id, HotKey k, uint vk)
        {
            if (N.RegisterHotKey(msgHwnd, id, k.Mods | N.MOD_NOREPEAT, vk)) return 0;
            int e = Marshal.GetLastWin32Error();
            return e == 0 ? -1 : e;
        }

        static void DisarmOnInput()
        {
            armed = false;
            N.UnregisterHotKey(msgHwnd, HK_STOP); N.UnregisterHotKey(msgHwnd, HK_STOP_ALIAS); N.UnregisterHotKey(msgHwnd, HK_GRANT);
            if (kbHook != IntPtr.Zero) { N.UnhookWindowsHookEx(kbHook); kbHook = IntPtr.Zero; }
            if (msHook != IntPtr.Zero) { N.UnhookWindowsHookEx(msHook); msHook = IntPtr.Zero; }
            if (indicatorHwnd != IntPtr.Zero) { IntPtr h = indicatorHwnd; indicatorHwnd = IntPtr.Zero; N.DestroyWindow(h); }
        }

        // The indicator is created visible and destroyed on disarm — it is never
        // shown, hidden, moved or resized after creation (no ShowWindow/SetWindowPos).
        static void CreateIndicator()
        {
            if (indicatorHwnd != IntPtr.Zero) return;
            var mons = Monitors();
            Mon m = null;
            foreach (var x in mons) if ((x.Device ?? "").EndsWith("DISPLAY1", StringComparison.OrdinalIgnoreCase)) m = x;
            if (m == null) foreach (var x in mons) if (x.Primary) m = x;
            if (m == null && mons.Count > 0) m = mons[0];
            if (m == null) return;
            double sc = m.Dpi > 0 ? m.Dpi / 96.0 : 1.0;
            int w = (int)(560 * sc), h = (int)(26 * sc);
            int x0 = m.L + (m.W - w) / 2, y0 = m.T;
            const uint WS_POPUP = 0x80000000, WS_VISIBLE = 0x10000000;
            const uint EX = 0x00000020 /*TRANSPARENT*/ | 0x08000000 /*NOACTIVATE*/ | 0x00000008 /*TOPMOST*/ | 0x00000080 /*TOOLWINDOW*/ | 0x00080000 /*LAYERED*/;
            indicatorHwnd = N.CreateWindowEx(EX, "MothershipHandIndicator", "The Watcher is on", WS_POPUP | WS_VISIBLE, x0, y0, w, h, IntPtr.Zero, IntPtr.Zero, N.GetModuleHandle(null), IntPtr.Zero);
            if (indicatorHwnd != IntPtr.Zero) N.SetLayeredWindowAttributes(indicatorHwnd, 0, 225, 2 /*LWA_ALPHA*/);
            else Log("indicator window failed: " + Marshal.GetLastWin32Error());
        }

        static string IndicatorText()
        {
            string t = "THE WATCHER IS ON — " + (policy != null ? policy.Stop.Combo : "the stop key") + " stops it";
            if (!elevated) t += " · NOT ELEVATED (read+click)";
            return t;
        }

        static void PaintIndicator(IntPtr h)
        {
            N.PAINTSTRUCT ps;
            IntPtr hdc = N.BeginPaint(h, out ps);
            try
            {
                N.RECT rc; N.GetClientRect(h, out rc);
                using (var g = Graphics.FromHdc(hdc))
                using (var bg = new SolidBrush(Color.FromArgb(178, 34, 34)))
                using (var font = new Font("Segoe UI", Math.Max(10, (rc.Bottom - rc.Top) * 0.52f), FontStyle.Bold, GraphicsUnit.Pixel))
                using (var fmt = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
                {
                    g.FillRectangle(bg, 0, 0, rc.Right, rc.Bottom);
                    g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
                    g.DrawString(IndicatorText(), font, Brushes.White, new RectangleF(0, 0, rc.Right, rc.Bottom), fmt);
                }
            }
            catch { }
            finally { N.EndPaint(h, ref ps); }
        }

        /* ---------------------------------------------------- SendInput -- */

        static bool Live(int gen) { return armed && Volatile.Read(ref stopGen) == gen; }

        // The stopped row as a throwable, for a stop seen deep inside a send.
        static HandFail StopFail()
        {
            J s = Stopped();
            return new HandFail("stopped", (string)s.Get("reason"), new J().Set("by", s.Get("by")).Set("step", s.Get("step")));
        }

        // The act's own guard, re-run right before every pattern call, message
        // and SetForegroundWindow: still armed, no stop since the act began, and
        // in Notepad the ACTIVE tab is still the hand's (Lenny's tab never is);
        // with c.Tab set, still exactly that tab (a close names the one it closes).
        static void Guard(ActCtx c)
        {
            if (!Live(c.Gen)) throw StopFail();
            if (!c.Notepad) return;
            string title = Title(c.Root);
            bool mine = c.Tab != null ? SameTabName(c.Tab, title) : ActiveOwnTab(c.Root, title) != null;
            if (!mine) throw Refuse("refused: not mine (the active tab is now \"" + Clip(title, 80) + "\")");
        }

        static HandFail FocusFail(ActCtx c, J focus)
        {
            if (c.Sent == 0) return new HandFail("refused", "refused: focus check failed, typed nothing", new J().Set("focus", focus).Set("typed", 0));
            return new HandFail("stopped", "focus lost mid-input after " + c.Sent + " units — stopped", new J().Set("focus", focus).Set("typed", c.Sent));
        }

        static void Track(N.INPUT x)
        {
            if (x.type == N.INPUT_KEYBOARD && (x.u.ki.dwFlags & N.KEYEVENTF_UNICODE) == 0)
            {
                ushort vk = x.u.ki.wVk;
                if ((x.u.ki.dwFlags & N.KEYEVENTF_KEYUP) != 0) heldKeys.Remove(vk);
                else heldKeys[vk] = (ushort)(x.u.ki.wScan | (((x.u.ki.dwFlags & N.KEYEVENTF_EXTENDEDKEY) != 0) ? 0x8000 : 0));
            }
            else if (x.type == N.INPUT_MOUSE)
            {
                if ((x.u.mi.dwFlags & N.MOUSEEVENTF_LEFTDOWN) != 0) heldLeft = true;
                if ((x.u.mi.dwFlags & N.MOUSEEVENTF_LEFTUP) != 0) heldLeft = false;
            }
        }

        // Every injection passes two gates under one lock with ReleaseAll:
        // armed with no stop since the act began (once a stop has bumped the
        // generation nothing new can go down), and the foreground window
        // RE-READ here, right before SendInput, still rooted at the target —
        // the 09-27 failure was keys landing in a window that had just come forward.
        static void Inject(ActCtx c, N.INPUT[] ins) { Inject(c, ins, false); }

        // modGuard (type): Ctrl / Alt / Win re-read under the lock, right before
        // SendInput. Shift is left to WaitModsUp: the hand's own LShift up from the
        // previous char may not have reached the async state yet.
        static void Inject(ActCtx c, N.INPUT[] ins, bool modGuard)
        {
            IntPtr fg;
            lock (inputLock)
            {
                if (!Live(c.Gen)) throw StopFail();
                if (modGuard) { string m = HeldModifier(false); if (m != null) throw ModHeldFail(c, m); }
                fg = N.GetForegroundWindow();
                if (fg != IntPtr.Zero && Root(fg) == c.Root)
                {
                    for (int i = 0; i < ins.Length; i++)
                    {
                        if (ins[i].type == N.INPUT_KEYBOARD) ins[i].u.ki.dwExtraInfo = Sig; else ins[i].u.mi.dwExtraInfo = Sig;
                    }
                    uint n = N.SendInput((uint)ins.Length, ins, Marshal.SizeOf(typeof(N.INPUT)));
                    // What did go out is tracked even on a short batch, so a key
                    // that went down is released by whoever handles the throw.
                    for (int i = 0; i < n && i < ins.Length; i++) Track(ins[i]);
                    if (n != ins.Length) throw new HandFail("error", "SendInput sent " + n + " of " + ins.Length + " (err " + Marshal.GetLastWin32Error() + ")");
                    return;
                }
            }
            Win fw = fg == IntPtr.Zero ? null : Describe(Root(fg));
            throw FocusFail(c, new J().Set("fg", false).Set("fgHwnd", fg.ToInt64()).Set("fgExe", fw == null ? null : fw.Exe).Set("at", "right before SendInput"));
        }

        // Releases what the HAND holds — never Lenny's own physical keys, which
        // an injected key-up would desync.
        static List<string> ReleaseAll()
        {
            var released = new List<string>();
            lock (inputLock)
            {
                var ups = new List<N.INPUT>();
                foreach (var kv in heldKeys)
                {
                    var i = new N.INPUT { type = N.INPUT_KEYBOARD };
                    i.u.ki.wVk = kv.Key; i.u.ki.wScan = (ushort)(kv.Value & 0x7FFF);
                    i.u.ki.dwFlags = N.KEYEVENTF_KEYUP | N.KEYEVENTF_SCANCODE | ((kv.Value & 0x8000) != 0 ? N.KEYEVENTF_EXTENDEDKEY : 0);
                    i.u.ki.dwExtraInfo = Sig;
                    ups.Add(i); released.Add("vk" + kv.Key);
                }
                if (heldLeft)
                {
                    var i = new N.INPUT { type = N.INPUT_MOUSE };
                    i.u.mi.dwFlags = N.MOUSEEVENTF_LEFTUP; i.u.mi.dwExtraInfo = Sig;
                    ups.Add(i); released.Add("left");
                }
                if (ups.Count > 0) N.SendInput((uint)ups.Count, ups.ToArray(), Marshal.SizeOf(typeof(N.INPUT)));
                heldKeys.Clear(); heldLeft = false;
            }
            return released;
        }

        static bool ExtVk(ushort vk) { return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E; }   // PgUp..arrows, Ins, Del

        static N.INPUT KeyScan(ushort vk, bool up)
        {
            uint scan = N.MapVirtualKey(vk, 0 /*MAPVK_VK_TO_VSC*/);
            return ScanKey(vk, (ushort)scan, up);
        }

        static N.INPUT ScanKey(ushort vk, ushort scan, bool up)
        {
            var i = new N.INPUT { type = N.INPUT_KEYBOARD };
            i.u.ki.wVk = vk; i.u.ki.wScan = scan;
            i.u.ki.dwFlags = N.KEYEVENTF_SCANCODE | (ExtVk(vk) ? N.KEYEVENTF_EXTENDEDKEY : 0) | (up ? N.KEYEVENTF_KEYUP : 0);
            return i;
        }

        // The 2026-10-02 garble (148 sent, 148 landed, runs replaced by their
        // last char) was VK_PACKET: the target resolves a queued packet's char at
        // PROCESSING time, so packets queued behind a stall all read as the
        // latest. A real keystroke carries its own VK + scan in every message.
        // So a char goes out as [LShift down?, key down, key up, LShift up?] in
        // ONE SendInput, mapped through the TARGET's layout. null = no safe
        // keystroke for it (unmapped, needs Ctrl/Alt/AltGr — never synthesized,
        // Ctrl+Alt+Y and Ctrl+Alt+Pause are the grant and stop keys — a dead
        // key, a control char, a surrogate half, or an IME layout): VK_PACKET, paced.
        static N.INPUT[] CharKeys(char c, IntPtr hkl, bool caps, bool ime)
        {
            if (ime || c < 0x20 || char.IsSurrogate(c)) return null;
            short vs = N.VkKeyScanExW(c, hkl);
            if (vs == -1) return null;
            int mods = (vs >> 8) & 0xFF;
            if ((mods & ~1) != 0) return null;   // Ctrl (2), Alt (4), AltGr (6), Hankaku and the rest: never synthesized
            ushort vk = (ushort)(vs & 0xFF);
            // Bit 31 of MAPVK_VK_TO_CHAR marks a dead key (US-Intl ' " ` ~ ^):
            // as a keystroke it would compose with the next char.
            if ((N.MapVirtualKeyExW(vk, 2 /*MAPVK_VK_TO_CHAR*/, hkl) & 0x80000000u) != 0) return null;
            uint scan = N.MapVirtualKeyExW(vk, 0 /*MAPVK_VK_TO_VSC*/, hkl);
            if (scan == 0 || scan > 0xFF) return null;
            bool shift = (mods & 1) != 0;
            // VkKeyScanEx answers for Caps Lock OFF; with it on, letters invert.
            if (caps && char.IsLetter(c)) shift = !shift;
            // Round trip: the key as the target will see it (that Shift, the Caps
            // Lock toggle) must give exactly c. MAPVK_VK_TO_CHAR only sees the
            // UNSHIFTED key, so this is what catches a dead key under Shift (US-Intl
            // ^ is Shift+6) and a letter whose key ignores Caps Lock (German ß).
            // One flip of Shift is tried; anything else takes VK_PACKET.
            if (!RoundTrips(c, vk, scan, shift, caps, hkl))
            {
                if (RoundTrips(c, vk, scan, !shift, caps, hkl)) shift = !shift;
                else return null;
            }
            var ins = new List<N.INPUT>(4);
            if (shift) ins.Add(ScanKey(0xA0 /*VK_LSHIFT*/, 0x2A, false));
            ins.Add(ScanKey(vk, (ushort)scan, false));
            ins.Add(ScanKey(vk, (ushort)scan, true));
            if (shift) ins.Add(ScanKey(0xA0, 0x2A, true));   // the up rides the same call; Track + ReleaseAll cover a short one
            return ins.ToArray();
        }

        static bool RoundTrips(char c, ushort vk, uint scan, bool shift, bool caps, IntPtr hkl)
        {
            var st = new byte[256];
            if (shift) { st[0x10] = 0x80; st[0xA0] = 0x80; }   // VK_SHIFT, VK_LSHIFT
            if (caps) st[0x14] = 0x01;                          // VK_CAPITAL toggled
            var buf = new char[8];
            int n;
            try { n = N.ToUnicodeEx(vk, scan, st, buf, buf.Length, 0x4, hkl); }
            catch (Exception) { return false; }
            return n == 1 && buf[0] == c;   // < 0 = dead key, 0 = nothing, > 1 = a pending dead key composed
        }

        // IME layouts (ja/zh/ko, or an IME HKL 0xE0xx_xxxx): real keystrokes
        // would go into composition, not the document — every char takes VK_PACKET.
        static bool ImeLayout(IntPtr hkl)
        {
            long h = hkl.ToInt64() & 0xFFFFFFFFL;
            int lang = (int)(h & 0x3FF);
            return ((h >> 28) & 0xF) == 0xE || lang == 0x11 || lang == 0x04 || lang == 0x12;
        }

        // A modifier Lenny holds (from before the act, or Ctrl+Alt mid stop-chord,
        // which IsHotkeyKey lets through) would turn a letter into Ctrl+W / Alt+F.
        static string HeldModifier(bool withShift)
        {
            if (withShift && (N.GetAsyncKeyState(0x10) & 0x8000) != 0) return "Shift";
            if ((N.GetAsyncKeyState(0x11) & 0x8000) != 0) return "Ctrl";
            if ((N.GetAsyncKeyState(0x12) & 0x8000) != 0) return "Alt";
            if ((N.GetAsyncKeyState(0x5B) & 0x8000) != 0 || (N.GetAsyncKeyState(0x5C) & 0x8000) != 0) return "Win";
            return null;
        }

        static HandFail ModHeldFail(ActCtx c, string mod)
        {
            if (c.Sent == 0) return new HandFail("refused", "refused: the " + mod + " key is held, typed nothing", new J().Set("typed", 0).Set("heldKey", mod));
            return new HandFail("stopped", "the " + mod + " key is held mid-input after " + c.Sent + " units — stopped", new J().Set("typed", c.Sent).Set("heldKey", mod));
        }

        // Waits (up to 1.5 s, long enough to finish a Ctrl+Alt+Pause) for every
        // modifier to come up; a stop that lands meanwhile ends the act as a stop.
        static void WaitModsUp(ActCtx c)
        {
            var sw = Stopwatch.StartNew();
            while (true)
            {
                if (!Live(c.Gen)) throw StopFail();
                string m = HeldModifier(true);
                if (m == null) return;
                if (sw.ElapsedMilliseconds >= 1500) throw ModHeldFail(c, m);
                Thread.Sleep(25);
            }
        }

        static N.INPUT[] UnicodeChar(char c)
        {
            var d = new N.INPUT { type = N.INPUT_KEYBOARD }; d.u.ki.wScan = c; d.u.ki.dwFlags = N.KEYEVENTF_UNICODE;
            var u = new N.INPUT { type = N.INPUT_KEYBOARD }; u.u.ki.wScan = c; u.u.ki.dwFlags = N.KEYEVENTF_UNICODE | N.KEYEVENTF_KEYUP;
            return new[] { d, u };
        }

        static N.INPUT MouseAbs(int x, int y, uint extra, uint data)
        {
            int vl = N.GetSystemMetrics(76), vt = N.GetSystemMetrics(77), vw = N.GetSystemMetrics(78), vh = N.GetSystemMetrics(79);
            var i = new N.INPUT { type = N.INPUT_MOUSE };
            i.u.mi.dx = (int)(((long)(x - vl) * 65535) / Math.Max(1, vw - 1));
            i.u.mi.dy = (int)(((long)(y - vt) * 65535) / Math.Max(1, vh - 1));
            i.u.mi.mouseData = data;
            i.u.mi.dwFlags = N.MOUSEEVENTF_MOVE | N.MOUSEEVENTF_ABSOLUTE | N.MOUSEEVENTF_VIRTUALDESK | extra;
            return i;
        }

        /* ------------------------------------------------------------ UIA -- */

        // UIA calls cross into other processes and can hang; each runs on its own
        // MTA thread with a deadline so the command thread always answers. A call
        // that changes something passes a SendGate: past the deadline it reports
        // `partial` (sentReason) once the call went out, and `UIA timeout` only
        // when the gate proves it never did — a late thread then cannot send.
        static T Uia<T>(Func<T> f, int ms, SendGate gate = null, string sentReason = null)
        {
            T result = default(T); Exception err = null;
            var t = new Thread(delegate() { try { result = f(); } catch (Exception e) { err = e; } }) { IsBackground = true };
            t.SetApartmentState(ApartmentState.MTA);
            t.Start();
            if (!t.Join(ms))
            {
                if (gate == null || gate.Abandon()) throw Refuse("UIA timeout");
                throw new HandFail("partial", (sentReason ?? "call sent") + "; no return in " + (ms / 1000) + " s",
                    new J().Set("done", false).Set("verified", new J().Set("how", "none — the call did not return").Set("readback", null)));
            }
            if (err != null)
            {
                if (err is HandFail) throw (HandFail)err;
                if (err is ElementNotAvailableException) throw Refuse("window gone");
                throw new HandFail("error", "UIA: " + err.GetType().Name + ": " + err.Message);
            }
            return result;
        }

        static string TypeName(ControlType ct) { return ct == null ? null : ct.ProgrammaticName.Replace("ControlType.", ""); }
        static string NodeId(int[] rid)
        {
            if (rid == null) return null;
            var p = new string[rid.Length];
            for (int i = 0; i < rid.Length; i++) p[i] = rid[i].ToString(CultureInfo.InvariantCulture);
            return string.Join(".", p);
        }
        static int[] ParseNodeId(string s)
        {
            try { var parts = s.Split('.'); var r = new int[parts.Length]; for (int i = 0; i < parts.Length; i++) r[i] = int.Parse(parts[i], CultureInfo.InvariantCulture); return r; }
            catch { return null; }
        }

        // Inside hwnd's subtree = the nearest ancestor that owns a native window
        // has `root` as its root (or root owner, for menu popups of the same app).
        static bool InsideWindow(AutomationElement el, IntPtr root)
        {
            var walker = TreeWalker.RawViewWalker;
            AutomationElement cur = el; int guard = 0;
            while (cur != null && guard++ < 80)
            {
                int h = 0;
                try { h = cur.Current.NativeWindowHandle; } catch (ElementNotAvailableException) { return false; }
                if (h != 0)
                {
                    IntPtr hw = new IntPtr(h);
                    return hw == root || N.GetAncestor(hw, N.GA_ROOT) == root || N.GetAncestor(hw, N.GA_ROOTOWNER) == root;
                }
                cur = walker.GetParent(cur);
            }
            return false;
        }

        // The focus check judges only by RE-READING the world — never by an API's
        // return value. GetForegroundWindow's root must be the target, and the
        // UIA focused element must sit inside it. The SAME read also says what
        // that element is — the one keys and clicks actually reach — so the
        // password / money / link refusals hold for it, not just for the
        // resolved target; with `target`, OnTarget says focus is on it or inside it.
        static Focus FocusState(IntPtr root, AutomationElement target = null)
        {
            var f = new Focus();
            f.Fg = N.GetForegroundWindow();
            f.FgOk = f.Fg != IntPtr.Zero && Root(f.Fg) == root;
            try
            {
                Uia<bool>(delegate
                {
                    var el = AutomationElement.FocusedElement;
                    if (el == null) return false;
                    var c = el.Current;
                    f.Type = TypeName(c.ControlType); f.Name = Clip(c.Name, 200); f.AutomationId = c.AutomationId;
                    f.IsPassword = c.IsPassword;
                    f.Money = Money.IsMatch(c.Name ?? "") || Money.IsMatch(c.AutomationId ?? "");
                    f.IsLink = InLink(el);
                    f.In = InsideWindow(el, root);
                    if (target != null) f.OnTarget = SameOrInside(el, target);
                    return true;
                }, 4000);
            }
            catch (HandFail) { f.In = false; }
            return f;
        }

        // A Hyperlink, or text sitting inside one (a few ancestors up).
        static bool InLink(AutomationElement el)
        {
            var walker = TreeWalker.ControlViewWalker;
            AutomationElement cur = el;
            for (int i = 0; cur != null && i < 4; i++)
            {
                try { if (cur.Current.ControlType == ControlType.Hyperlink) return true; } catch (ElementNotAvailableException) { return false; }
                cur = walker.GetParent(cur);
            }
            return false;
        }

        static bool SameOrInside(AutomationElement el, AutomationElement target)
        {
            var walker = TreeWalker.RawViewWalker;
            AutomationElement cur = el;
            for (int i = 0; cur != null && i < 40; i++)
            {
                try { if (Automation.Compare(cur, target)) return true; } catch (ElementNotAvailableException) { return false; }
                cur = walker.GetParent(cur);
            }
            return false;
        }

        // Rule 6 in full, for click / type / keys / scroll: the foreground and the
        // focused element re-read, then the refusals by name on what has focus.
        // mustBeOnTarget (a `type` at a named element): focus must be on it or inside it.
        static void CheckFocus(ActCtx c, Win w, AutomationElement target, bool mustBeOnTarget)
        {
            Focus f = FocusState(c.Root, mustBeOnTarget ? target : null);
            if (!(f.FgOk && f.In)) throw FocusFail(c, FocusJson(f));
            J extra = new J().Set("focus", FocusJson(f)).Set("typed", c.Sent);
            if (f.IsPassword) throw new HandFail("refused", "refused: password field (it has focus)", extra);
            if (f.Money) throw new HandFail("refused", "refused: money control — ask Lenny (it has focus)", extra);
            if (f.IsLink && IsMailChat(w)) throw new HandFail("refused", "refused: link in a mail or chat app (it has focus)", extra);
            if (!f.OnTarget)
            {
                if (c.Sent == 0) throw new HandFail("refused", "refused: focus check failed, typed nothing (focus is on \"" + Clip(f.Name, 60) + "\", not the target)", extra);
                throw new HandFail("stopped", "focus moved off the target after " + c.Sent + " units — stopped", extra);
            }
        }

        static AutomationElement FirstOf(AutomationElement scope, ControlType ct)
        {
            return scope.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ct));
        }

        // The windows a menu or flyout of `root` may open in: windows root OWNS,
        // and unowned same-process popup/menu-class windows that overlap root and
        // hold no tab or document of their own. NEVER just any window of the same
        // process — Store Notepad runs every one of Lenny's Notepad windows in one.
        static HashSet<IntPtr> PopupsOf(IntPtr root)
        {
            uint pid; N.GetWindowThreadProcessId(root, out pid);
            N.RECT rr; bool haveRect = N.GetWindowRect(root, out rr);
            var owned = new HashSet<IntPtr>(); var maybe = new List<IntPtr>();
            foreach (var hw in TopWindows(delegate(IntPtr h) { uint p2; N.GetWindowThreadProcessId(h, out p2); return p2 == pid && h != root; }))
            {
                if (N.GetAncestor(hw, N.GA_ROOTOWNER) == root || N.GetWindow(hw, N.GW_OWNER) == root) { owned.Add(hw); continue; }
                if (!PopupClass.IsMatch(ClassOf(hw))) continue;
                N.RECT pr;
                if (!haveRect || !N.GetWindowRect(hw, out pr)) continue;
                if (pr.Left < rr.Right && pr.Right > rr.Left && pr.Top < rr.Bottom && pr.Bottom > rr.Top) maybe.Add(hw);
            }
            var tabOrDoc = new OrCondition(new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem),
                                           new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document));
            foreach (var hw in maybe)
            {
                try { if (AutomationElement.FromHandle(hw).FindFirst(TreeScope.Descendants, tabOrDoc) == null) owned.Add(hw); } catch { }
            }
            return owned;
        }

        // Inside root or one of its popups, judged by the nearest ancestor that
        // owns a native window — never by where the search happened to find it.
        static bool InsideAny(AutomationElement el, IntPtr root, HashSet<IntPtr> popups)
        {
            if (InsideWindow(el, root)) return true;
            var walker = TreeWalker.RawViewWalker;
            AutomationElement cur = el; int guard = 0;
            while (cur != null && guard++ < 80)
            {
                int h = 0;
                try { h = cur.Current.NativeWindowHandle; } catch (ElementNotAvailableException) { return false; }
                if (h != 0) { IntPtr hw = new IntPtr(h); return popups.Contains(hw) || popups.Contains(N.GetAncestor(hw, N.GA_ROOT)); }
                cur = walker.GetParent(cur);
            }
            return false;
        }

        // Target resolution: nodeId (UIA RuntimeId from `tree`) → automationId →
        // exact name → the window itself. root's own popups (menus) are searched
        // when the window's own subtree has no match, and whatever is found must
        // sit inside root or one of those popups, or it is `refused: not mine`.
        static AutomationElement Resolve(IntPtr root, Dictionary<string, object> target, string action, out string how)
        {
            how = "window";
            AutomationElement rootEl = AutomationElement.FromHandle(root);
            string nodeId = S(target, "nodeId"), autoId = S(target, "automationId"), name = S(target, "name");
            Condition cond = null;
            if (!string.IsNullOrEmpty(nodeId))
            {
                int[] rid = ParseNodeId(nodeId);
                if (rid == null) throw Refuse("bad nodeId " + nodeId);
                cond = new PropertyCondition(AutomationElement.RuntimeIdProperty, rid); how = "nodeId " + nodeId;
            }
            else if (!string.IsNullOrEmpty(autoId)) { cond = new PropertyCondition(AutomationElement.AutomationIdProperty, autoId); how = "automationId " + autoId; }
            else if (!string.IsNullOrEmpty(name)) { cond = new PropertyCondition(AutomationElement.NameProperty, name); how = "name \"" + name + "\""; }
            if (cond == null) return rootEl;

            var hits = new List<AutomationElement>();
            foreach (AutomationElement el in rootEl.FindAll(TreeScope.Subtree, cond)) hits.Add(el);
            var popups = new HashSet<IntPtr>();
            if (hits.Count == 0)
            {
                popups = PopupsOf(root);
                foreach (var ph in popups)
                {
                    AutomationElement pop;
                    try { pop = AutomationElement.FromHandle(ph); } catch { continue; }
                    foreach (AutomationElement el in pop.FindAll(TreeScope.Subtree, cond)) hits.Add(el);
                }
            }
            if (hits.Count == 0) throw Refuse("element not found: " + how);
            AutomationElement pick = hits[0];
            if (hits.Count > 1)
            {
                // Several elements share the name: keep the ones that can do this action.
                var fit = new List<AutomationElement>();
                foreach (var e in hits) if (Supports(e, action)) fit.Add(e);
                if (fit.Count != 1) throw Refuse("ambiguous " + how + ": " + hits.Count + " elements");
                pick = fit[0];
            }
            if (!InsideAny(pick, root, popups)) throw Refuse("refused: not mine (" + how + " is in another window)");
            return pick;
        }

        static bool Supports(AutomationElement el, string action)
        {
            switch (action)
            {
                case "invoke": return (bool)el.GetCurrentPropertyValue(AutomationElement.IsInvokePatternAvailableProperty);
                case "toggle": return (bool)el.GetCurrentPropertyValue(AutomationElement.IsTogglePatternAvailableProperty);
                case "expand": case "collapse": return (bool)el.GetCurrentPropertyValue(AutomationElement.IsExpandCollapsePatternAvailableProperty);
                case "select": return (bool)el.GetCurrentPropertyValue(AutomationElement.IsSelectionItemPatternAvailableProperty);
                case "setvalue": return (bool)el.GetCurrentPropertyValue(AutomationElement.IsValuePatternAvailableProperty);
                default: return true;
            }
        }

        static string ReadAllText(AutomationElement el, out string via)
        {
            object pat;
            if (el.TryGetCurrentPattern(TextPattern.Pattern, out pat)) { via = "TextPattern"; return ((TextPattern)pat).DocumentRange.GetText(1000000); }
            if (el.TryGetCurrentPattern(ValuePattern.Pattern, out pat)) { via = "ValuePattern"; return ((ValuePattern)pat).Current.Value; }
            via = null; return null;
        }

        /* ---------------------------------------------- selfcheck + arm -- */

        static J CmdSelfcheck()
        {
            Desk d = CheckDesktop();
            var mons = Monitors();
            var hk = new J();
            try { RunOnInput(delegate { hk = HotkeyTest(); }); }
            catch (HandFail f) { hk.Set("error", f.Reason); }
            bool uia = false;
            try { uia = Uia<bool>(delegate { return AutomationElement.RootElement != null && AutomationElement.RootElement.Current.ControlType != null; }, 4000); } catch { uia = false; }
            return Ok().Set("il", il).Set("elevated", elevated).Set("elevationType", elevationType).Set("desktop", d.Name)
                .Set("locked", d.Locked).Set("connectState", d.Connect).Set("sessionFlags", d.Flags).Set("dpiAware", DpiAware()).Set("dpiAwareSet", dpiAwareSet)
                .Set("monitors", MonitorsJson(mons)).Set("virtual", VirtualJson())
                .Set("spiForegroundLockTimeout", SpiLockTimeout()).Set("idleMs", IdleMs())
                .Set("hotkeys", hk).Set("policyLoaded", policy != null).Set("policyError", policyError).Set("uia", uia)
                .Set("armed", armed).Set("inputSize", Marshal.SizeOf(typeof(N.INPUT))).Set("pid", Process.GetCurrentProcess().Id)
                .Set("keyboard", KeyboardJson());
        }

        // The hand's own layout + Caps Lock as this thread sees them. `type` maps
        // through the TARGET's layout instead (its reply carries `layout`).
        static J KeyboardJson()
        {
            IntPtr hkl = N.GetKeyboardLayout(0);
            return new J().Set("layout", (hkl.ToInt64() & 0xFFFFFFFFL).ToString("X8", CultureInfo.InvariantCulture))
                .Set("ime", ImeLayout(hkl)).Set("capsLock", (N.GetKeyState(0x14) & 1) != 0);
        }

        // Registers and at once unregisters each key to learn whether it is free.
        // While armed the hand holds them itself, which is the answer.
        static J HotkeyTest()
        {
            var r = new J();
            if (policy == null) return r.Set("stop", new J().Set("combo", null).Set("free", false)).Set("grant", new J().Set("combo", null).Set("free", false)).Set("note", "policy not loaded");
            if (armed) return r.Set("stop", new J().Set("combo", policy.Stop.Combo).Set("free", true).Set("heldByHand", true))
                .Set("grant", new J().Set("combo", policy.Grant.Combo).Set("free", true).Set("heldByHand", true));
            int e1 = TryRegister(HK_TEST, policy.Stop, policy.Stop.Vk); if (e1 == 0) N.UnregisterHotKey(msgHwnd, HK_TEST);
            var stop = new J().Set("combo", policy.Stop.Combo);
            bool aliasFree = true;
            if (NeedsBreakAlias(policy.Stop))
            {
                int e2 = TryRegister(HK_TEST, policy.Stop, 0x03); if (e2 == 0) N.UnregisterHotKey(msgHwnd, HK_TEST);
                aliasFree = e2 == 0;
                stop.Set("breakAlias", new J().Set("vk", 3).Set("free", aliasFree).Set("err", e2 == 0 ? null : (object)e2));
            }
            stop.Set("free", e1 == 0 && aliasFree);
            if (e1 != 0) stop.Set("err", e1);
            int e3 = TryRegister(HK_TEST, policy.Grant, policy.Grant.Vk); if (e3 == 0) N.UnregisterHotKey(msgHwnd, HK_TEST);
            var grant = new J().Set("combo", policy.Grant.Combo).Set("free", e3 == 0);
            if (e3 != 0) grant.Set("err", e3);
            return r.Set("stop", stop).Set("grant", grant);
        }

        static J CmdArm()
        {
            if (armed) throw Refuse("already armed");
            Desk d = CheckDesktop();
            if (d.Reason != null) return new J().Set("ok", false).Set("status", "locked").Set("reason", d.Reason).Set("desktop", d.Name);
            string err;
            var p = Policy.Load(policyPath, out err);   // re-read at arm time: the file is the truth
            if (p == null) throw Refuse("policy unreadable: " + err);
            policy = p; policyError = null;
            string refusal = null;
            RunOnInput(delegate
            {
                // Layer 1 of the stop switch: no stop key, no arm.
                int e = TryRegister(HK_STOP, p.Stop, p.Stop.Vk);
                if (e == 0 && NeedsBreakAlias(p.Stop)) { e = TryRegister(HK_STOP_ALIAS, p.Stop, 0x03); if (e != 0) N.UnregisterHotKey(msgHwnd, HK_STOP); }
                if (e != 0) { refusal = "stop key taken — not arming"; return; }
                if (TryRegister(HK_GRANT, p.Grant, p.Grant.Vk) != 0)
                {
                    N.UnregisterHotKey(msgHwnd, HK_STOP); N.UnregisterHotKey(msgHwnd, HK_STOP_ALIAS);
                    refusal = "grant key taken"; return;
                }
                // Layer 2: the human-touch yield. Hooks run only while armed.
                IntPtr mod = N.GetModuleHandle(null);
                kbHook = N.SetWindowsHookEx(13 /*WH_KEYBOARD_LL*/, kbProc, mod, 0);
                msHook = N.SetWindowsHookEx(14 /*WH_MOUSE_LL*/, msProc, mod, 0);
                if (kbHook == IntPtr.Zero || msHook == IntPtr.Zero)
                {
                    int he = Marshal.GetLastWin32Error();
                    DisarmOnInput();
                    refusal = "input hooks failed (err " + he + ") — not arming"; return;
                }
                touchStopped = false;
                CreateIndicator();
                // The indicator shows whenever armed: no indicator, no arm —
                // fail closed, the same as a stop key that cannot register.
                if (indicatorHwnd == IntPtr.Zero)
                {
                    DisarmOnInput();
                    refusal = "indicator failed — not arming"; return;
                }
                armed = true;
            });
            if (refusal != null) throw Refuse(refusal);
            Emit(new J().Set("ev", "state").Set("armed", true).Set("indicator", "on"));
            var r = Ok().Set("armed", true).Set("stopKey", p.Stop.Combo).Set("grantKey", p.Grant.Combo).Set("il", il).Set("elevated", elevated)
                .Set("tierMode", elevated ? "full" : "read+click").Set("monitors", MonitorsJson(Monitors())).Set("virtual", VirtualJson())
                .Set("indicator", "on");
            if (NeedsBreakAlias(p.Stop)) r.Set("stopKeyAlias", "VK_CANCEL (Ctrl+Pause arrives as Break)");
            if (!elevated)
            {
                Log("ARMED WITHOUT ELEVATION (IL " + il + "): full tier capped to read+click");
                r.Set("warning", "NOT ELEVATED (IL " + il + ") — the full tier is capped to read+click");
            }
            return r;
        }

        // release and disarm: the same stop, always answered, never queued. The
        // process stays alive; stdin EOF is what ends it.
        // Never refused: if the input thread does not answer, the keys are still
        // released here, `armed` is already false (which makes any hook or hotkey
        // still registered inert), and the reply says so as `partial`.
        static J CmdRelease()
        {
            bool was = armed;
            StopNow("release");
            string disarmErr = null;
            try { RunOnInput(DisarmOnInput); } catch (HandFail f) { disarmErr = f.Reason; }
            var released = ReleaseAll();
            if (was) Emit(new J().Set("ev", "state").Set("armed", false).Set("indicator", indicatorHwnd == IntPtr.Zero ? "off" : "on"));
            bool up;
            lock (inputLock) up = heldKeys.Count == 0 && !heldLeft;
            bool hooksOff = kbHook == IntPtr.Zero && msHook == IntPtr.Zero;
            var r = Ok().Set("armed", false).Set("indicator", indicatorHwnd == IntPtr.Zero ? "off" : "on").Set("buttonsUp", up).Set("modifiersUp", up)
                .Set("released", released).Set("hooksOff", hooksOff);
            if (disarmErr != null)
                r.Set("status", "partial").Set("reason", "keys released and armed=false, but " + disarmErr + " — hooks " + (hooksOff ? "off" : "still set (inert while disarmed)") + ", indicator " + (indicatorHwnd == IntPtr.Zero ? "off" : "still on"));
            return r;
        }

        /* ------------------------------------------------------ reading -- */

        static J CmdForeground()
        {
            IntPtr fg = N.GetForegroundWindow();
            if (fg == IntPtr.Zero) throw Refuse("no foreground window");
            IntPtr root = Root(fg);
            Win w = Describe(root);
            var focused = new J().Set("type", null).Set("name", null).Set("automationId", null).Set("inTarget", null);
            if (w.Tier != "excluded")
            {
                try
                {
                    Uia<bool>(delegate
                    {
                        var el = AutomationElement.FocusedElement;
                        if (el != null) focused.Set("type", TypeName(el.Current.ControlType)).Set("name", Clip(el.Current.Name, 200)).Set("automationId", el.Current.AutomationId);
                        return true;
                    }, 4000);
                }
                catch (HandFail f) { focused.Set("error", f.Reason); }
            }
            var r = Ok();
            foreach (var kv in WinJson(w, true).Items) r.Set(kv.Key, kv.Value);
            return r.Set("focused", focused);
        }

        static J CmdScreenshot(Dictionary<string, object> p)
        {
            var sw = Stopwatch.StartNew();
            int which = (int)L(p, "monitor", 1);
            Mon m = null;
            var mons = Monitors();
            foreach (var x in mons) if (x.Index == which) m = x;
            if (m == null) throw Refuse("no such monitor");
            if (string.IsNullOrEmpty(shotsDir)) throw Refuse("no --shots dir");
            Directory.CreateDirectory(shotsDir);
            string name = Regex.Replace(S(p, "id") ?? ("shot" + Now()), @"[^A-Za-z0-9_\-]", "_");
            string file = Path.Combine(shotsDir, name + ".jpg");
            var blacked = new List<J>();
            using (var full = new Bitmap(m.W, m.H, PixelFormat.Format24bppRgb))
            {
                try { using (var g = Graphics.FromImage(full)) g.CopyFromScreen(m.L, m.T, 0, 0, new Size(m.W, m.H), CopyPixelOperation.SourceCopy); }
                catch (Exception e) { throw new HandFail("error", "capture failed: " + e.Message); }
                if (AllBlack(full)) throw Refuse("capture black");
                // Excluded windows go black BEFORE the image leaves the exe. The
                // list is empty on Lenny's word (2026-10-02); the path stays live.
                using (var g = Graphics.FromImage(full))
                {
                    var all = TopWindows(delegate(IntPtr hw) { return true; });
                    foreach (var h in all)
                    {
                        int cloaked; if (N.DwmGetWindowAttributeInt(h, 14 /*DWMWA_CLOAKED*/, out cloaked, 4) == 0 && cloaked != 0) continue;
                        if (N.IsIconic(h)) continue;
                        Win w = Describe(h);
                        if (w.Tier != "excluded") continue;
                        N.RECT r;
                        if (N.DwmGetWindowAttribute(h, 9 /*DWMWA_EXTENDED_FRAME_BOUNDS*/, out r, Marshal.SizeOf(typeof(N.RECT))) != 0) continue;
                        var rect = Rectangle.Intersect(new Rectangle(r.Left - m.L, r.Top - m.T, r.Right - r.Left, r.Bottom - r.Top), new Rectangle(0, 0, m.W, m.H));
                        if (rect.Width <= 0 || rect.Height <= 0) continue;
                        g.FillRectangle(Brushes.Black, rect);
                        blacked.Add(new J().Set("hwnd", h.ToInt64()).Set("exe", w.Exe));
                    }
                }
                using (var small = new Bitmap(1280, 720, PixelFormat.Format24bppRgb))
                {
                    using (var g = Graphics.FromImage(small))
                    {
                        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                        g.DrawImage(full, new Rectangle(0, 0, 1280, 720));
                    }
                    ImageCodecInfo jpg = null;
                    foreach (var c in ImageCodecInfo.GetImageEncoders()) if (c.MimeType == "image/jpeg") jpg = c;
                    using (var ep = new EncoderParameters(1))
                    {
                        ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 75L);
                        small.Save(file, jpg, ep);
                    }
                }
            }
            // The SYSTEM foreground, which may sit on the other monitor: it carries
            // its hwnd (so a tree can aim at exactly it), its rect and the monitor
            // its centre is on (null when off every monitor, e.g. minimized).
            IntPtr fg = N.GetForegroundWindow();
            J fgj = null;
            if (fg != IntPtr.Zero)
            {
                IntPtr fr = Root(fg);
                fgj = WinJson(Describe(fr), false);
                N.RECT wr;
                bool haveRect = N.DwmGetWindowAttribute(fr, 9 /*DWMWA_EXTENDED_FRAME_BOUNDS*/, out wr, Marshal.SizeOf(typeof(N.RECT))) == 0 || N.GetWindowRect(fr, out wr);
                object onMon = null;
                if (haveRect)
                {
                    fgj.Set("rect", new J().Set("l", wr.Left).Set("t", wr.Top).Set("w", wr.Right - wr.Left).Set("h", wr.Bottom - wr.Top));
                    long cx = ((long)wr.Left + wr.Right) / 2, cy = ((long)wr.Top + wr.Bottom) / 2;
                    foreach (var x in mons) if (cx >= x.L && cx < x.L + x.W && cy >= x.T && cy < x.T + x.H) { onMon = x.Index; break; }
                }
                else fgj.Set("rect", null);
                fgj.Set("monitor", onMon);
            }
            return Ok().Set("file", file).Set("bytes", new FileInfo(file).Length).Set("width", 1280).Set("height", 720)
                .Set("scale", m.W / 1280.0).Set("scaleY", m.H / 720.0).Set("origin", new J().Set("x", m.L).Set("y", m.T))
                .Set("monitor", m.Index).Set("foreground", fgj).Set("blackedOut", blacked).Set("ms", sw.ElapsedMilliseconds);
        }

        static bool AllBlack(Bitmap b)
        {
            for (int yi = 0; yi < 18; yi++)
                for (int xi = 0; xi < 32; xi++)
                {
                    Color c = b.GetPixel((int)((xi + 0.5) * b.Width / 32), (int)((yi + 0.5) * b.Height / 18));
                    if (c.R != 0 || c.G != 0 || c.B != 0) return false;
                }
            return true;
        }

        // tree target: {hwnd} | {pid, any?} | {title}. A title or pid that names
        // more than one window is refused, never guessed — unless the caller says
        // {pid, any:true}: then the first visible titled top-level window of that
        // pid in Z-order (topmost first) answers, for a multi-window process such
        // as Windows Terminal when any one of its windows will do.
        static IntPtr TargetWindow(Dictionary<string, object> t)
        {
            if (t == null) throw Refuse("target required ({hwnd} | {pid, any?} | {title})");
            long hv = L(t, "hwnd", 0);
            if (hv != 0) { IntPtr hh = new IntPtr(hv); if (!N.IsWindow(hh)) throw Refuse("window gone"); return Root(hh); }
            long pid = L(t, "pid", 0);
            if (pid != 0)
            {
                var hs = TopWindows(delegate(IntPtr hw) { uint p2; N.GetWindowThreadProcessId(hw, out p2); return p2 == pid && Title(hw).Length > 0 && N.GetAncestor(hw, N.GA_ROOTOWNER) == hw; });
                if (hs.Count == 0) throw Refuse("window gone");
                if (hs.Count > 1 && !B(t, "any", false)) throw Refuse("ambiguous pid: " + hs.Count + " windows");
                return hs[0];
            }
            string title = S(t, "title");
            if (!string.IsNullOrEmpty(title))
            {
                var exact = TopWindows(delegate(IntPtr hw) { return Title(hw) == title; });
                if (exact.Count == 1) return exact[0];
                if (exact.Count > 1) throw Refuse("ambiguous title: " + exact.Count + " windows");
                var sub = TopWindows(delegate(IntPtr hw) { return Title(hw).IndexOf(title, StringComparison.OrdinalIgnoreCase) >= 0; });
                if (sub.Count == 1) return sub[0];
                if (sub.Count > 1) throw Refuse("ambiguous title: " + sub.Count + " windows");
                throw Refuse("window gone");
            }
            throw Refuse("target required ({hwnd} | {pid, any?} | {title})");
        }

        static readonly AutomationProperty[] PatternProps = {
            AutomationElement.IsInvokePatternAvailableProperty, AutomationElement.IsValuePatternAvailableProperty,
            AutomationElement.IsTextPatternAvailableProperty, AutomationElement.IsTogglePatternAvailableProperty,
            AutomationElement.IsExpandCollapsePatternAvailableProperty, AutomationElement.IsSelectionItemPatternAvailableProperty,
            AutomationElement.IsSelectionPatternAvailableProperty, AutomationElement.IsScrollPatternAvailableProperty,
            AutomationElement.IsWindowPatternAvailableProperty, AutomationElement.IsTransformPatternAvailableProperty };
        static readonly string[] PatternNames = { "Invoke", "Value", "Text", "Toggle", "ExpandCollapse", "SelectionItem", "Selection", "Scroll", "Window", "Transform" };

        static J CmdTree(Dictionary<string, object> p)
        {
            var sw = Stopwatch.StartNew();
            IntPtr root = TargetWindow(D(p, "target"));
            Win w = Describe(root);
            if (w.Tier == "excluded") throw Refuse("excluded window");
            int depth = (int)Math.Max(1, Math.Min(6, L(p, "depth", 3)));
            int max = (int)Math.Max(1, Math.Min(400, L(p, "max", 200)));
            bool truncated = false;
            var nodes = Uia<List<J>>(delegate
            {
                var cr = new CacheRequest();
                cr.TreeFilter = Automation.ControlViewCondition;
                cr.Add(AutomationElement.ControlTypeProperty); cr.Add(AutomationElement.NameProperty); cr.Add(AutomationElement.AutomationIdProperty);
                cr.Add(AutomationElement.ClassNameProperty); cr.Add(AutomationElement.BoundingRectangleProperty); cr.Add(AutomationElement.IsEnabledProperty);
                cr.Add(AutomationElement.HasKeyboardFocusProperty); cr.Add(AutomationElement.IsPasswordProperty); cr.Add(AutomationElement.IsOffscreenProperty);
                cr.Add(AutomationElement.RuntimeIdProperty);
                foreach (var pp in PatternProps) cr.Add(pp);
                var list = new List<J>();
                using (cr.Activate())
                {
                    var walker = new TreeWalker(Automation.ControlViewCondition);
                    var rootEl = AutomationElement.FromHandle(root).GetUpdatedCache(cr);
                    // Breadth-first, so a `max` cut keeps the top of the window, not one deep branch.
                    var q = new Queue<KeyValuePair<AutomationElement, KeyValuePair<string, int>>>();
                    q.Enqueue(new KeyValuePair<AutomationElement, KeyValuePair<string, int>>(rootEl, new KeyValuePair<string, int>(null, 0)));
                    while (q.Count > 0)
                    {
                        if (list.Count >= max) { truncated = true; break; }
                        var item = q.Dequeue();
                        var el = item.Key; string parent = item.Value.Key; int lvl = item.Value.Value;
                        J node;
                        try { node = NodeJson(el, parent); } catch (ElementNotAvailableException) { continue; }
                        list.Add(node);
                        if (lvl >= depth) continue;
                        AutomationElement child = null;
                        try { child = walker.GetFirstChild(el, cr); } catch (ElementNotAvailableException) { }
                        while (child != null)
                        {
                            q.Enqueue(new KeyValuePair<AutomationElement, KeyValuePair<string, int>>(child, new KeyValuePair<string, int>((string)node.Get("id"), lvl + 1)));
                            try { child = walker.GetNextSibling(child, cr); } catch (ElementNotAvailableException) { child = null; }
                        }
                    }
                }
                return list;
            }, 12000);
            return Ok().Set("root", WinJson(w, false)).Set("nodes", nodes).Set("truncated", truncated).Set("ms", sw.ElapsedMilliseconds);
        }

        static J NodeJson(AutomationElement el, string parent)
        {
            var c = el.Cached;
            var rid = el.GetCachedPropertyValue(AutomationElement.RuntimeIdProperty) as int[];
            var pats = new List<string>();
            for (int i = 0; i < PatternProps.Length; i++)
            {
                object v = el.GetCachedPropertyValue(PatternProps[i]);
                if (v is bool && (bool)v) pats.Add(PatternNames[i]);
            }
            System.Windows.Rect r = c.BoundingRectangle;
            object rect = r.IsEmpty ? null : (object)new J().Set("l", (int)r.Left).Set("t", (int)r.Top).Set("w", (int)r.Width).Set("h", (int)r.Height);
            return new J().Set("id", NodeId(rid)).Set("parent", parent).Set("type", TypeName(c.ControlType)).Set("name", Clip(c.Name, 200))
                .Set("automationId", c.AutomationId).Set("className", c.ClassName).Set("rect", rect).Set("patterns", pats)
                .Set("enabled", c.IsEnabled).Set("focused", c.HasKeyboardFocus).Set("isPassword", c.IsPassword).Set("offscreen", c.IsOffscreen);
        }

        static J CmdReadText(Dictionary<string, object> p)
        {
            var sw = Stopwatch.StartNew();
            long hv = L(p, "hwnd", 0);
            IntPtr hh = new IntPtr(hv);
            if (hv == 0 || !N.IsWindow(hh)) throw Refuse("window gone");
            IntPtr root = Root(hh);
            Win w = Describe(root);
            if (w.Tier == "excluded") throw Refuse("excluded window");
            var target = D(p, "target");
            string via = null;
            string text = Uia<string>(delegate
            {
                AutomationElement el;
                if (target != null && (Has(target, "nodeId") || Has(target, "automationId") || Has(target, "name"))) { string hw; el = Resolve(root, target, "read", out hw); }
                else el = FirstOf(AutomationElement.FromHandle(root), ControlType.Document) ?? AutomationElement.FromHandle(root);
                if (el.Current.IsPassword) throw Refuse("refused: password field");
                return ReadAllText(el, out via);
            }, 8000);
            if (via == null) throw Refuse("no text pattern");
            return Ok().Set("text", text).Set("via", via).Set("length", text == null ? 0 : text.Length).Set("ms", sw.ElapsedMilliseconds);
        }

        /* ------------------------------------------------- the foreground -- */

        static readonly string[] ProbeNames = { null, "SetForegroundWindow alone", "AttachThreadInput + SetForegroundWindow + BringWindowToTop", "UIA SetFocus on the document element", "grant key then SetForegroundWindow" };

        // A grant is fresh (pressed within GrantFreshMs) and unused; taking it
        // makes it single-use — one SetForegroundWindow per press.
        static bool TakeGrant()
        {
            long g = Interlocked.Read(ref grantAt);
            if (g == 0 || g <= Interlocked.Read(ref grantUsedAt) || Now() - g > GrantFreshMs) return false;
            Interlocked.Exchange(ref grantUsedAt, g);
            return true;
        }

        static J CmdProbe(int gen, Dictionary<string, object> p)
        {
            var sw = Stopwatch.StartNew();
            long hv = L(p, "hwnd", 0);
            IntPtr hh = new IntPtr(hv);
            if (hv == 0 || !N.IsWindow(hh)) throw Refuse("window gone");
            IntPtr root = Root(hh);
            int method = (int)L(p, "method", 0);
            if (method < 1 || method > 4) throw Refuse("method must be 1, 2, 3 or 4");
            // The probe moves the foreground, so it runs only on a window that
            // holds the hand's own tab (slice 2 acts on exactly that).
            if (OwnTabIn(root) == null) throw Refuse("not mine: probe-foreground runs only on a window holding the Watcher's own tab");
            Focus before = FocusState(root);
            uint spi = SpiLockTimeout(); long idle = IdleMs();
            bool grantUsed = false;
            if (method == 4)
            {
                // Waiting for Lenny's press is not an act: a touch on his way to
                // the keyboard does not cancel it. The stop key and release do.
                int wait = (int)Math.Max(1000, Math.Min(20000, L(p, "grantWaitMs", 20000)));
                var until = Stopwatch.StartNew();
                while (!TakeGrant())
                {
                    if (!Live(gen)) return Stopped();
                    if (until.ElapsedMilliseconds > wait) throw Refuse("grant not pressed within " + wait + " ms");
                    Thread.Sleep(40);
                }
                grantUsed = true;
                idle = IdleMs();
            }
            // Up to 20 s may have passed: the desktop is re-checked before anything moves.
            Desk dk = CheckDesktop();
            if (dk.Reason != null) return new J().Set("ok", false).Set("status", "locked").Set("reason", dk.Reason).Set("desktop", dk.Name).Set("grantUsed", grantUsed);
            if (!Live(gen)) return Stopped();
            currentStep = 1;
            uint fgPid = 0; if (before.Fg != IntPtr.Zero) N.GetWindowThreadProcessId(before.Fg, out fgPid);
            var pc = new ActCtx { Gen = gen, Root = root };
            switch (method)
            {
                case 1: Guard(pc); N.SetForegroundWindow(root); break;
                case 2:
                    {
                        uint dummy; uint fgTid = before.Fg == IntPtr.Zero ? 0 : N.GetWindowThreadProcessId(before.Fg, out dummy);
                        uint me = N.GetCurrentThreadId();
                        Guard(pc);
                        bool att = fgTid != 0 && fgTid != me && N.AttachThreadInput(me, fgTid, true);
                        try { N.SetForegroundWindow(root); N.BringWindowToTop(root); }
                        finally { if (att) N.AttachThreadInput(me, fgTid, false); }
                        break;
                    }
                case 3:
                    {
                        var gate = new SendGate(delegate { Guard(pc); });
                        Uia<bool>(delegate
                        {
                            var rootEl = AutomationElement.FromHandle(root);
                            var doc = FirstOf(rootEl, ControlType.Document) ?? FirstOf(rootEl, ControlType.Edit);
                            if (doc == null) throw Refuse("no document element to focus");
                            gate.Go(); doc.SetFocus(); return true;
                        }, 5000, gate, "UIA SetFocus sent");
                        break;
                    }
                case 4: Guard(pc); N.SetForegroundWindow(root); break;
            }
            Thread.Sleep(250);
            // Judged ONLY by re-reading the foreground and the focused element.
            Focus after = FocusState(root);
            bool passed = after.FgOk && after.In;
            Desk d = CheckDesktop();
            string cond;
            int myPid = Process.GetCurrentProcess().Id;
            if (grantUsed) cond = "the calling process received the last input event (grant key " + (policy != null ? policy.Grant.Combo : "") + ")";
            else if (before.Fg == IntPtr.Zero) cond = "there was no foreground window";
            else if (fgPid == myPid) cond = "the calling process was the foreground process";
            else if (idle >= 0 && spi > 0 && idle >= spi) cond = "the foreground lock time-out had expired (idle " + idle + " ms >= " + spi + " ms)";
            else if (before.FgOk) cond = "the target was already the foreground window";
            else if (passed) cond = "passed with no documented condition observed (foreground pid " + fgPid + ", idle " + idle + " ms < lock " + spi + " ms)";
            else cond = "no documented condition held (foreground pid " + fgPid + ", idle " + idle + " ms < lock " + spi + " ms)";
            return Ok().Set("method", method).Set("name", ProbeNames[method]).Set("passed", passed)
                .Set("before", FocusJson(before)).Set("after", FocusJson(after))
                .Set("spiLockTimeout", spi).Set("idleMs", idle).Set("locked", d.Locked).Set("grantUsed", grantUsed)
                .Set("conditionHeld", cond).Set("ms", sw.ElapsedMilliseconds);
        }

        static J FocusJson(Focus f)
        {
            Win w = f.Fg == IntPtr.Zero ? null : Describe(Root(f.Fg));
            return new J().Set("fg", f.FgOk).Set("focusedIn", f.In).Set("fgHwnd", f.Fg.ToInt64()).Set("fgExe", w == null ? null : w.Exe)
                .Set("focusedType", f.Type).Set("focusedName", f.Name);
        }

        static J Stopped()
        {
            ReleaseAll();
            int step = currentStep;
            return new J().Set("ok", false).Set("status", "stopped").Set("reason", "stopped by you at step " + (step < 0 ? 0 : step)).Set("by", lastStopBy).Set("step", StepOrNull(step));
        }

        /* ------------------------------------------------------------ act -- */

        static readonly HashSet<string> Actions = new HashSet<string> { "invoke", "toggle", "expand", "collapse", "select", "setvalue", "wm_settext", "click", "type", "keys", "scroll" };
        static readonly HashSet<string> InputActions = new HashSet<string> { "click", "type", "keys", "scroll" };
        static readonly Regex ResizeWords = new Regex(@"^(move|resize|maximi[sz]e|minimi[sz]e|restore|snap|maximize-restore)$", RegexOptions.IgnoreCase);
        static readonly Regex CloseName = new Regex(@"^(close\b.*|exit|quit)$", RegexOptions.IgnoreCase);

        // The Act rules of PROTOCOL.md, in order, before anything moves:
        // 1 desktop + lock, 2 armed (both in RunQueued), 3 tier by image path,
        // 4 refusals by name, 5 the action, 6 the focus check before input,
        // 8 readback before `done`, 9 any stop returns `stopped` with keys up.
        // Rule 7 (input only for proven foreground methods) lives in lib/hand.js.
        static J CmdAct(int gen, Dictionary<string, object> p)
        {
            var sw = Stopwatch.StartNew();
            string opId = S(p, "opId") ?? "";
            string action = (S(p, "action") ?? "").ToLowerInvariant();
            // A repeated opId returns the earlier receipt; nothing is sent twice.
            lock (receipts)
            {
                J prior;
                if (opId.Length > 0 && receipts.TryGetValue(opId, out prior))
                {
                    var again = new J(); foreach (var kv in prior.Items) again.Set(kv.Key, kv.Value);
                    return again.Set("repeat", true);
                }
            }
            var target = D(p, "target");
            if (target == null) throw Refuse("target required ({hwnd, nodeId? | automationId? | name?})");
            if (ResizeWords.IsMatch(action)) throw Refuse("refused: would resize");
            if (action == "close") throw Refuse("refused: not mine");
            if (!Actions.Contains(action)) throw Refuse("unknown action " + action);
            // A chord is parsed and judged first — before the focus check, so a
            // refused chord never spends a grant on SetForegroundWindow.
            Chord chord = action == "keys" ? ParseChord(S(p, "keys") ?? "") : null;
            long hv = L(target, "hwnd", 0);
            IntPtr hh = new IntPtr(hv);
            if (hv == 0 || !N.IsWindow(hh)) throw Refuse("window gone");
            IntPtr root = Root(hh);
            Win w = Describe(root);

            // Rule 3: the tier of the owning process's image path.
            if (w.Tier == "excluded") throw Refuse("refused: excluded window");
            if (w.Tier == "unknown") throw Refuse("refused: cannot read the owner's image path — not acting");
            if (w.Tier == "read") throw Refuse("refused: read tier");
            string tier = w.Tier;
            if (tier == "full" && !elevated) tier = "click";   // not elevated: the hand arms in read+click only
            if (tier == "click" && action != "click" && action != "scroll")
                throw Refuse(w.Tier == "click" ? "refused: click tier" : "refused: click tier (the Watcher is not elevated: " + il + ")");

            // Rule 4, window level: another agent's conversation, Lenny's own tabs, unsaved docs, credentials.
            if (PathHit(w.Image, AgentImages) || (w.Tier == "click" && AgentTitle.IsMatch(w.Title ?? "")))
                throw Refuse("refused: another agent's window");
            if (w.Tier == "click")
            {
                string agent = AgentInTree(w.Pid);
                if (agent != null) throw Refuse("refused: another agent's window (" + agent + " runs in it)");
            }
            string title = w.Title ?? "";
            OwnTab active = ActiveOwnTab(root, title);
            if (IsNotepad(w))
            {
                if (OwnTabsIn(root).Count == 0) throw Refuse("refused: not mine (no tab of the Watcher's in this Notepad window)");
                if (active == null) throw Refuse("refused: not mine (the active tab is \"" + Clip(title, 80) + "\")");
            }
            if (title.StartsWith("*") && active == null) throw Refuse("refused: dirty doc not mine");
            if ((w.Class ?? "").IndexOf("Credential", StringComparison.OrdinalIgnoreCase) >= 0) throw Refuse("refused: password field");
            if (w.Exe != null && (w.Exe.Equals("CredentialUIBroker.exe", StringComparison.OrdinalIgnoreCase) || w.Exe.Equals("consent.exe", StringComparison.OrdinalIgnoreCase)))
                throw Refuse("refused: password field");

            // Resolve the element (inside root or its own popups only), then rule 4 by name on it.
            string how = null;
            int[] clickXY = null;
            var click = D(p, "click");
            if (click != null && Has(click, "x") && Has(click, "y")) clickXY = new[] { (int)L(click, "x", 0), (int)L(click, "y", 0) };
            bool named = !string.IsNullOrEmpty(S(target, "nodeId")) || !string.IsNullOrEmpty(S(target, "automationId")) || !string.IsNullOrEmpty(S(target, "name"));
            AutomationElement el = Uia<AutomationElement>(delegate { string hw; var found = Resolve(root, target, action, out hw); how = hw; return found; }, 8000);
            Uia<bool>(delegate
            {
                var c = el.Current;
                if (c.IsPassword) throw Refuse("refused: password field");
                if (Money.IsMatch(c.Name ?? "") || Money.IsMatch(c.AutomationId ?? "")) throw Refuse("refused: money control — ask Lenny");
                string nm = (c.Name ?? "").Trim(), aid = c.AutomationId ?? "";
                if (ResizeWords.IsMatch(nm) || ResizeWords.IsMatch(aid) || c.ControlType == ControlType.TitleBar) throw Refuse("refused: would resize");
                // Closing anything is close-own-tab's job alone.
                if (CloseName.IsMatch(nm) || aid.Equals("Close", StringComparison.OrdinalIgnoreCase) || aid.IndexOf("CloseButton", StringComparison.OrdinalIgnoreCase) >= 0)
                    throw Refuse("refused: not mine");
                // A Notepad tab that is not the hand's own (its Name is "<file>. Unmodified." — SameTabName).
                if (c.ControlType == ControlType.TabItem && IsNotepad(w))
                {
                    bool own = false;
                    foreach (var o in OwnTabsIn(root)) if (SameTabName(o.TabName, nm)) own = true;
                    if (!own) throw Refuse("refused: not mine");
                }
                if (IsMailChat(w) && (action == "invoke" || action == "click" || action == "select") && InLink(el))
                    throw Refuse("refused: link in a mail or chat app");
                return true;
            }, 5000);

            // Rule 9: a stop that landed while the checks ran (the generation was
            // read before the armed check, in RunQueued) ends the act here.
            if (!Live(gen)) return Stopped();
            var ctx = new ActCtx { Gen = gen, Root = root, Notepad = IsNotepad(w) };
            touchStopped = false; inFlight = true; currentStep = 1;
            var r = Ok().Set("done", true).Set("action", action);
            bool grantUsed = false;
            try
            {
                if (InputActions.Contains(action))
                {
                    // Rule 6: the focus check, before any key or click. A fresh grant
                    // (the one documented route) buys exactly one SetForegroundWindow,
                    // and the full check runs after it.
                    currentStep = 2;
                    Focus f = FocusState(root);
                    if (!(f.FgOk && f.In) && TakeGrant())
                    {
                        grantUsed = true;
                        Desk dk = CheckDesktop();
                        if (dk.Reason != null) return new J().Set("ok", false).Set("status", "locked").Set("reason", dk.Reason).Set("desktop", dk.Name).Set("grantUsed", true);
                        Guard(ctx);
                        N.SetForegroundWindow(root);
                        Thread.Sleep(200);
                    }
                    CheckFocus(ctx, w, el, action == "type" && named);
                    r.Set("via", "input");
                    switch (action)
                    {
                        case "click": DoClick(ctx, w, el, clickXY, r); break;
                        case "scroll": DoScroll(ctx, w, el, (int)L(p, "amount", -3), r); break;
                        case "type": DoType(ctx, w, el, named, S(p, "text") ?? "", (int)Math.Max(0, Math.Min(200, L(p, "charDelayMs", 12))), r); break;
                        case "keys": DoKeys(ctx, chord, r); break;
                    }
                }
                else if (action == "wm_settext") DoSetText(ctx, el, S(p, "text") ?? "", r);
                else DoPattern(ctx, el, action, S(p, "text"), r);
            }
            catch (HandFail hf)
            {
                if (hf.Status != "partial") throw;
                // The call went out and did not return: receipted like a success,
                // so a retry of this opId never sends it a second time.
                J pr = FailRow(hf).Set("action", action).Set("target", how).Set("grantUsed", grantUsed).Set("ms", sw.ElapsedMilliseconds);
                if (opId.Length > 0) lock (receipts) receipts[opId] = pr;
                return pr;
            }

            if (!(r.Get("ok") is bool) || !(bool)r.Get("ok")) return r;
            r.Set("target", how).Set("grantUsed", grantUsed).Set("ms", sw.ElapsedMilliseconds);
            if (opId.Length > 0) lock (receipts) receipts[opId] = r;
            return r;
        }

        static void Mismatch(string expected, string actual, string how)
        {
            throw new HandFail("error", "readback mismatch: expected \"" + Clip(expected, 160) + "\", read \"" + Clip(actual, 160) + "\"",
                new J().Set("verified", new J().Set("how", how).Set("readback", Clip(actual, 2000))).Set("expected", Clip(expected, 2000)));
        }

        static bool SameText(string a, string b) { return (NormNl(a) ?? "").TrimEnd('\n') == (NormNl(b) ?? "").TrimEnd('\n'); }

        static void Merge(J r, J s) { foreach (var kv in s.Items) r.Set(kv.Key, kv.Value); r.Set("done", false); }

        // UIA patterns: no cursor, no focus, no keystroke. The call goes out only
        // through the gate (stop, armed, own tab re-checked at that instant).
        // Readback is the pattern's own state after the call.
        static void DoPattern(ActCtx ctx, AutomationElement el, string action, string text, J r)
        {
            r.Set("via", "uia");
            currentStep = 3;
            string how = null; object readback = null;
            var gate = new SendGate(delegate { Guard(ctx); });
            // Invoke on a control that opens a modal can block until the modal
            // closes; past the deadline a SENT call is `partial`, never a refusal.
            Uia<bool>(delegate
            {
                object pat;
                switch (action)
                {
                    case "invoke":
                        if (!el.TryGetCurrentPattern(InvokePattern.Pattern, out pat)) throw Refuse("no invoke pattern");
                        gate.Go(); ((InvokePattern)pat).Invoke(); break;
                    case "toggle":
                        if (!el.TryGetCurrentPattern(TogglePattern.Pattern, out pat)) throw Refuse("no toggle pattern");
                        gate.Go(); ((TogglePattern)pat).Toggle(); break;
                    case "expand":
                        if (!el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pat)) throw Refuse("no expand/collapse pattern");
                        gate.Go(); ((ExpandCollapsePattern)pat).Expand(); break;
                    case "collapse":
                        if (!el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pat)) throw Refuse("no expand/collapse pattern");
                        gate.Go(); ((ExpandCollapsePattern)pat).Collapse(); break;
                    case "select":
                        if (!el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat)) throw Refuse("no selection-item pattern");
                        gate.Go(); ((SelectionItemPattern)pat).Select(); break;
                    case "setvalue":
                        if (!el.TryGetCurrentPattern(ValuePattern.Pattern, out pat)) throw Refuse("no value pattern");
                        if (((ValuePattern)pat).Current.IsReadOnly) throw Refuse("value is read-only");
                        gate.Go(); ((ValuePattern)pat).SetValue(text ?? ""); break;
                }
                return true;
            }, 6000, gate, action == "invoke" ? "invoke sent (a modal may be open)" : action + " sent");
            if (!Live(ctx.Gen)) { Merge(r, Stopped()); return; }
            currentStep = 4;
            Thread.Sleep(120);
            try
            {
                Uia<bool>(delegate
                {
                    object pat;
                    switch (action)
                    {
                        case "invoke":
                            how = "InvokePattern.Invoke returned; element re-read";
                            try { readback = new J().Set("exists", true).Set("enabled", el.Current.IsEnabled); }
                            catch (ElementNotAvailableException) { readback = new J().Set("exists", false); }
                            break;
                        case "toggle":
                            el.TryGetCurrentPattern(TogglePattern.Pattern, out pat);
                            how = "TogglePattern.ToggleState"; readback = ((TogglePattern)pat).Current.ToggleState.ToString();
                            break;
                        case "expand":
                        case "collapse":
                            {
                                el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pat);
                                var st = ((ExpandCollapsePattern)pat).Current.ExpandCollapseState;
                                how = "ExpandCollapsePattern.ExpandCollapseState"; readback = st.ToString();
                                bool good = action == "expand" ? (st == ExpandCollapseState.Expanded || st == ExpandCollapseState.PartiallyExpanded) : st == ExpandCollapseState.Collapsed;
                                if (!good) Mismatch(action == "expand" ? "Expanded" : "Collapsed", st.ToString(), how);
                                break;
                            }
                        case "select":
                            {
                                el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat);
                                how = "SelectionItemPattern.IsSelected";
                                bool sel = ((SelectionItemPattern)pat).Current.IsSelected; readback = sel;
                                if (!sel) Mismatch("selected", "not selected", how);
                                break;
                            }
                        case "setvalue":
                            {
                                string via; string got;
                                if (el.TryGetCurrentPattern(ValuePattern.Pattern, out pat)) { got = ((ValuePattern)pat).Current.Value; via = "ValuePattern.Value"; }
                                else got = ReadAllText(el, out via);
                                how = via + " equals the text (line endings normalized)"; readback = Clip(got, 2000);
                                if (!SameText(got, text ?? "")) Mismatch(text ?? "", got, how);
                                break;
                            }
                    }
                    return true;
                }, 5000);
            }
            catch (HandFail f)
            {
                // A menu item that closed its own menu is gone after Invoke — the expected end.
                if (action == "invoke" && f.Reason == "window gone") { how = "InvokePattern.Invoke returned; element gone after (menu closed)"; readback = new J().Set("exists", false); }
                else throw;
            }
            r.Set("verified", new J().Set("how", how).Set("readback", readback));
        }

        // WM_SETTEXT to a CHILD control of the target window only: sent to a
        // top-level window it would retitle it, and a control under any other
        // root is not the hand's to write.
        static void DoSetText(ActCtx ctx, AutomationElement el, string text, J r)
        {
            r.Set("via", "message");
            currentStep = 3;
            int hv = Uia<int>(delegate { return el.Current.NativeWindowHandle; }, 4000);
            IntPtr h = new IntPtr(hv);
            if (hv == 0) throw Refuse("target has no window handle for WM_SETTEXT");
            if (h == ctx.Root || Root(h) == h) throw Refuse("refused: wm_settext needs a child control (it would retitle the window)");
            if (Root(h) != ctx.Root) throw Refuse("refused: not mine (that control belongs to another window)");
            Guard(ctx);
            IntPtr res;
            if (N.SendMessageTimeoutStr(h, N.WM_SETTEXT, IntPtr.Zero, text, N.SMTO_ABORTIFHUNG, 5000, out res) == IntPtr.Zero)
                throw new HandFail("error", "WM_SETTEXT timed out or failed (err " + Marshal.GetLastWin32Error() + ")");
            currentStep = 4;
            IntPtr len;
            N.SendMessageTimeoutPtr(h, N.WM_GETTEXTLENGTH, IntPtr.Zero, IntPtr.Zero, N.SMTO_ABORTIFHUNG, 5000, out len);
            var sb = new StringBuilder((int)Math.Min(4000000, len.ToInt64() + 2));
            N.SendMessageTimeoutSb(h, N.WM_GETTEXT, new IntPtr(sb.Capacity), sb, N.SMTO_ABORTIFHUNG, 5000, out res);
            string got = sb.ToString();
            string how = "WM_GETTEXT equals the text (line endings normalized)";
            if (!SameText(got, text)) Mismatch(text, got, how);
            r.Set("verified", new J().Set("how", how).Set("readback", Clip(got, 2000)));
        }

        static Mon MonitorOf(int x, int y)
        {
            var mons = Monitors();
            foreach (var m in mons) if (x >= m.L && x < m.L + m.W && y >= m.T && y < m.T + m.H) return m;
            Mon best = null; long bd = long.MaxValue;
            foreach (var m in mons)
            {
                long dx = Math.Max(0, Math.Max(m.L - x, x - (m.L + m.W - 1))), dy = Math.Max(0, Math.Max(m.T - y, y - (m.T + m.H - 1)));
                if (dx * dx + dy * dy < bd) { bd = dx * dx + dy * dy; best = m; }
            }
            return best;
        }

        static void DoClick(ActCtx ctx, Win w, AutomationElement el, int[] xy, J r)
        {
            IntPtr root = ctx.Root;
            int x, y;
            if (xy != null) { x = xy[0]; y = xy[1]; }
            else
            {
                System.Windows.Rect rc = Uia<System.Windows.Rect>(delegate { return el.Current.BoundingRectangle; }, 4000);
                if (rc.IsEmpty || rc.Width <= 0 || rc.Height <= 0) throw Refuse("target has no rect to click");
                x = (int)(rc.Left + rc.Width / 2); y = (int)(rc.Top + rc.Height / 2);
            }
            // Clamp to the monitor, not the window: maximized windows hang past it.
            Mon m = MonitorOf(x, y);
            if (m != null) { x = Math.Max(m.L, Math.Min(m.L + m.W - 1, x)); y = Math.Max(m.T, Math.Min(m.T + m.H - 1, y)); }
            IntPtr under = N.WindowFromPoint(new N.POINT { X = x, Y = y });
            if (under == IntPtr.Zero || (Root(under) != root && N.GetAncestor(under, N.GA_ROOTOWNER) != root))
            {
                Win uw = under == IntPtr.Zero ? null : Describe(Root(under));
                throw Refuse("refused: click point (" + x + "," + y + ") is on " + (uw == null ? "no window" : (uw.Exe ?? "?")) + ", not the target");
            }
            // Links in mail and chat apps are refused by name, wherever the point lands.
            if (IsMailChat(w))
            {
                int px = x, py = y;
                bool link = Uia<bool>(delegate { var at = AutomationElement.FromPoint(new System.Windows.Point(px, py)); return at != null && InLink(at); }, 4000);
                if (link) throw Refuse("refused: link in a mail or chat app");
            }
            // The rect read and the hit test took time: rule 6 again, in full,
            // right before the first event (Inject re-reads the foreground per event).
            CheckFocus(ctx, w, null, false);
            currentStep = 3;
            Inject(ctx, new[] { MouseAbs(x, y, 0, 0) }); ctx.Sent++;
            currentStep = 4;
            Inject(ctx, new[] { MouseAbs(x, y, N.MOUSEEVENTF_LEFTDOWN, 0) }); ctx.Sent++;
            currentStep = 5;
            // The button-up goes even after a stop: never leave a button held.
            lock (inputLock)
            {
                var up = MouseAbs(x, y, N.MOUSEEVENTF_LEFTUP, 0); up.u.mi.dwExtraInfo = Sig;
                N.SendInput(1, new[] { up }, Marshal.SizeOf(typeof(N.INPUT))); heldLeft = false;
            }
            if (!Live(ctx.Gen)) { Merge(r, Stopped()); return; }
            Thread.Sleep(150);
            Focus f = FocusState(root);
            r.Set("at", new J().Set("x", x).Set("y", y)).Set("verified", new J().Set("how", "foreground + focused element re-read after the click").Set("readback", FocusJson(f)));
            if (!f.FgOk) Mismatch("target still foreground", "foreground moved", "GetForegroundWindow re-read");
        }

        static void DoScroll(ActCtx ctx, Win w, AutomationElement el, int notches, J r)
        {
            IntPtr root = ctx.Root;
            System.Windows.Rect rc = Uia<System.Windows.Rect>(delegate { return el.Current.BoundingRectangle; }, 4000);
            if (rc.IsEmpty) throw Refuse("target has no rect to scroll");
            int x = (int)(rc.Left + rc.Width / 2), y = (int)(rc.Top + rc.Height / 2);
            Mon m = MonitorOf(x, y);
            if (m != null) { x = Math.Max(m.L, Math.Min(m.L + m.W - 1, x)); y = Math.Max(m.T, Math.Min(m.T + m.H - 1, y)); }
            IntPtr under = N.WindowFromPoint(new N.POINT { X = x, Y = y });
            if (under == IntPtr.Zero || Root(under) != root) throw Refuse("refused: scroll point is not on the target window");
            notches = Math.Max(-20, Math.Min(20, notches == 0 ? -3 : notches));
            CheckFocus(ctx, w, null, false);   // rule 6 in full, after the rect read, before the first event
            currentStep = 3;
            Inject(ctx, new[] { MouseAbs(x, y, 0, 0) }); ctx.Sent++;
            currentStep = 4;
            Inject(ctx, new[] { MouseAbs(x, y, N.MOUSEEVENTF_WHEEL, unchecked((uint)(notches * 120))) }); ctx.Sent++;
            Thread.Sleep(120);
            Focus f = FocusState(root);
            r.Set("notches", notches).Set("verified", new J().Set("how", "foreground re-read after the wheel").Set("readback", FocusJson(f)));
        }

        // `type`, one character per SendInput call, verified as it goes.
        // Mappable chars are real keystrokes through the target's layout
        // (CharKeys); the rest are VK_PACKET, sent one at a time and only after
        // the document shows the previous one. Every 16 chars, at each paced
        // packet, and at the end, the document must hold the prefix sent so far.
        // tn = the text with line endings normalized: one input unit = one char
        // of tn (\r\n is one Enter), so tn.Substring(0, ctx.Sent) is what went out.
        static void DoType(ActCtx ctx, Win w, AutomationElement el, bool named, string text, int delayMs, J r)
        {
            string tn = NormNl(text) ?? "";
            // The TARGET thread's layout, read once per act (the hand's own thread
            // may differ, and a wrong one types the wrong punctuation). A layout
            // switch mid-run is a physical key, so the human-touch stop catches it.
            uint tpid; uint tid = N.GetWindowThreadProcessId(ctx.Root, out tpid);
            IntPtr hkl = N.GetKeyboardLayout(tid);
            if (hkl == IntPtr.Zero) hkl = N.GetKeyboardLayout(0);
            bool ime = ImeLayout(hkl);
            // Read from the hand's thread; a stale toggle shows as a case mismatch
            // in the readback, never as a silent pass.
            bool caps = (N.GetKeyState(0x14 /*VK_CAPITAL*/) & 1) != 0;
            string layout = (hkl.ToInt64() & 0xFFFFFFFFL).ToString("X8", CultureInfo.InvariantCulture);
            int nScan = 0, nUni = 0, nEnter = 0, nTab = 0;
            // The document BEFORE the first char: one read, so every later read
            // knows where the typed text went in (anchored, not "anywhere"). A
            // failed read leaves it null and the comparison falls back to the
            // start of the document.
            string baseNd = null;
            try { string bv; string b0 = ReadDoc(el, ctx.Root, 1500, out bv); baseNd = NormNl(b0); }
            catch (Exception) { baseNd = null; }
            try
            {
                for (int i = 0; i < text.Length; i++)
                {
                    char c = text[i];
                    currentStep = 3 + ctx.Sent;
                    N.INPUT[] ins;
                    bool packet = false;
                    if (c == '\r' && i + 1 < text.Length && text[i + 1] == '\n') continue;
                    if (c == '\r' || c == '\n') { ins = new[] { KeyScan(0x0D, false), KeyScan(0x0D, true) }; nEnter++; }
                    else if (c == '\t') { ins = new[] { KeyScan(0x09, false), KeyScan(0x09, true) }; nTab++; }
                    else
                    {
                        ins = CharKeys(c, hkl, caps, ime);
                        if (ins != null) nScan++;
                        else { ins = UnicodeChar(c); packet = true; nUni++; }
                    }
                    WaitModsUp(ctx);
                    Inject(ctx, ins, true);   // stop gate + modifier gate + foreground re-read before EVERY char
                    ctx.Sent++;
                    bool readNow = false;
                    if (packet)
                    {
                        // A high surrogate cannot show alone: its low half follows
                        // after a fixed 60 ms (no API confirms a packet was consumed;
                        // the pair's readback below is the proof).
                        if (char.IsHighSurrogate(c)) Thread.Sleep(60);
                        else { VerifyPrefix(ctx, el, tn, baseNd, ctx.Sent, true); readNow = true; }
                    }
                    if (ctx.Sent % 16 == 0)
                    {
                        if (!readNow) VerifyPrefix(ctx, el, tn, baseNd, CheckLen(tn, ctx.Sent), true);
                        // The full UIA check (focused element inside the target, on it
                        // when named, not a password / money / link box) every 16 chars.
                        CheckFocus(ctx, w, el, named);
                    }
                    if (delayMs > 0) Thread.Sleep(delayMs);
                }
            }
            catch (HandFail hf)
            {
                J extra = hf.Extra ?? new J();
                if (extra.Get("typed") == null) extra.Set("typed", ctx.Sent);
                extra.Set("keys", KeysJson(nScan, nUni, nEnter, nTab)).Set("layout", layout).Set("capsLock", caps);
                if (hf.Status == "stopped")
                {
                    // Keys up first (StopFail already did; a focus stop has not),
                    // then what the document holds - attached, never in the way.
                    ReleaseAll();
                    StopReadback(ctx, el, tn, baseNd, extra);
                }
                if (hf.Extra == null) throw new HandFail(hf.Status, hf.Reason, extra);
                throw;
            }
            r.Set("keys", KeysJson(nScan, nUni, nEnter, nTab)).Set("layout", layout).Set("capsLock", caps);
            if (!Live(ctx.Gen)) { Merge(r, Stopped()); r.Set("typed", ctx.Sent); StopReadback(ctx, el, tn, baseNd, r); return; }
            currentStep = 3 + ctx.Sent;
            // The end readback: the same lag-tolerant poll (it replaced a fixed
            // 200 ms sleep and one read), then the whole-text check on top. A
            // failure here carries keys / layout / capsLock like every other shape.
            string via, got, how;
            try
            {
                got = VerifyPrefix(ctx, el, tn, baseNd, CheckLen(tn, ctx.Sent), false, out via);
                how = (via ?? "no text pattern") + " contains the typed text (line endings normalized)";
                if ((NormNl(got) ?? "").IndexOf(tn, StringComparison.Ordinal) < 0) Mismatch(text, got, how);
            }
            catch (HandFail hf)
            {
                J extra = hf.Extra ?? new J();
                if (extra.Get("typed") == null) extra.Set("typed", ctx.Sent);
                extra.Set("keys", KeysJson(nScan, nUni, nEnter, nTab)).Set("layout", layout).Set("capsLock", caps);
                if (hf.Extra == null) throw new HandFail(hf.Status, hf.Reason, extra);
                throw;
            }
            r.Set("typed", ctx.Sent).Set("verified", new J().Set("how", how).Set("readback", Clip(got, 2000)));
        }

        static J KeysJson(int scan, int uni, int enter, int tab)
        {
            return new J().Set("scan", scan).Set("unicode", uni).Set("enter", enter).Set("tab", tab);
        }

        // A check point that falls right after a high surrogate compares up to
        // the char before it: the document cannot show half a pair.
        static int CheckLen(string tn, int sent)
        {
            return sent > 0 && sent <= tn.Length && char.IsHighSurrogate(tn[sent - 1]) ? sent - 1 : sent;
        }

        // The one document read for `type`: the target's TextPattern, else the
        // focused element's when it sits inside the target, else the window's first Document (what the end
        // readback has always used).
        static string ReadDoc(AutomationElement el, IntPtr root, int ms, out string via)
        {
            string v = null;
            string got = Uia<string>(delegate
            {
                AutomationElement src = el;
                object pat;
                if (!src.TryGetCurrentPattern(TextPattern.Pattern, out pat))
                {
                    // Only a focused element INSIDE the target: after a stop focus has
                    // most likely left (a click into another tab or Lenny's browser),
                    // and that window's text is not the Watcher's to read or report.
                    var foc = AutomationElement.FocusedElement;
                    if (foc != null && InsideWindow(foc, root) && foc.TryGetCurrentPattern(TextPattern.Pattern, out pat)) src = foc;
                    else src = FirstOf(AutomationElement.FromHandle(root), ControlType.Document) ?? src;
                }
                string vv;
                string t = ReadAllText(src, out vv);
                v = vv;
                return t;
            }, ms);
            via = v;
            return got;
        }

        // How much of tn[0..sent) the document holds WHERE THE TYPING WENT IN -
        // not "anywhere": the Stop-test line repeats every 73 chars, so an
        // unanchored search reports a garble at char 21 as one at char 229.
        // baseNd = the document before the first char. The typed text cannot
        // start later than P, the first index where the document now differs
        // from it; the candidates are P and the up-to-`sent` places before it
        // where the document's chars up to P are themselves the start of tn
        // (the first typed chars can equal the old ones), and that still end
        // with the old text that followed them (an insertion pushes it along;
        // if no candidate does - a selection was replaced - that test is
        // dropped). The one holding the longest run wins, ties to the later.
        // A fresh tab has P = 0: one candidate, a plain comparison from the
        // start. baseNd null (that read failed): the places from 0 to
        // (document length - sent).
        static int Anchored(string nd, string baseNd, string tn, int sent, out int anchor)
        {
            sent = Math.Min(sent, tn.Length);
            if (baseNd == null) return Math.Max(0, BestAnchor(nd, null, tn, sent, 0, Math.Max(0, nd.Length - sent), false, out anchor));
            int p = 0, m = Math.Min(nd.Length, baseNd.Length);
            while (p < m && nd[p] == baseNd[p]) p++;
            int lo = Math.Max(0, p - sent);
            int n = BestAnchor(nd, baseNd, tn, sent, lo, p, true, out anchor);
            if (n >= 0) return n;
            return Math.Max(0, BestAnchor(nd, baseNd, tn, sent, lo, p, false, out anchor));
        }

        static int BestAnchor(string nd, string baseNd, string tn, int sent, int lo, int hi, bool tail, out int anchor)
        {
            int best = -1; anchor = hi;
            for (int at = hi; at >= lo; at--)
            {
                int k = 0;
                while (k < sent && at + k < nd.Length && nd[at + k] == tn[k]) k++;
                if (baseNd != null && at < hi && k < hi - at) continue;
                if (tail)
                {
                    int t = baseNd.Length - at;
                    if (nd.Length - t < at || string.CompareOrdinal(nd, nd.Length - t, baseNd, at, t) != 0) continue;
                }
                if (k > best) { best = k; anchor = at; if (k >= sent) break; }
            }
            return best;
        }

        // The first char the document does not hold: up to 16 typed chars from
        // there, and the up-to-16 chars the document has in their place
        // ("" when the matched prefix ends the document).
        static J FirstBad(string nd, string tn, int sent, int n, int anchor)
        {
            if (n >= sent) return null;
            string exp = tn.Substring(n, Math.Min(16, sent - n));
            int from = anchor + n;
            string got = from >= nd.Length ? "" : nd.Substring(from, Math.Min(16, nd.Length - from));
            return new J().Set("at", n + 1).Set("expected", exp).Set("got", got);
        }

        static string VerifyPrefix(ActCtx ctx, AutomationElement el, string tn, string baseNd, int upto, bool stopAware)
        {
            string via;
            return VerifyPrefix(ctx, el, tn, baseNd, upto, stopAware, out via);
        }

        // The document must hold every char sent so far, where the typing went in.
        // A short read is lag first. The 750 ms lag window counts only QUICK reads:
        // while the target's UI thread is stalled the read blocks too, and when the
        // stall ends the UIA request is served BEFORE the queued keystrokes, so
        // that read comes back short. A read slower than 100 ms (or one that timed
        // out) restarts the window, and a mismatch needs 3 quick re-reads after the
        // last slow one; the whole wait is capped (8 s mid-type, 12 s at the end).
        // Mid-type reads get 1500 ms each, so a stop is never held long behind one.
        // Then a named mismatch at the first char it lacks, and typing stops there -
        // no further SendInput.
        static string VerifyPrefix(ActCtx ctx, AutomationElement el, string tn, string baseNd, int upto, bool stopAware, out string via)
        {
            int perRead = stopAware ? 1500 : 6000;
            int cap = stopAware ? 8000 : 12000;
            var total = Stopwatch.StartNew();
            var win = Stopwatch.StartNew();
            int quick = 0, n = 0, anchor = 0;
            string doc = null, nd = null;
            via = null;
            while (true)
            {
                if (stopAware && !Live(ctx.Gen)) throw StopFail();
                long t0 = total.ElapsedMilliseconds;
                string v, d;
                try { d = ReadDoc(el, ctx.Root, perRead, out v); }
                catch (HandFail f)
                {
                    // A timed-out read is the stall itself: wait it out, within the cap.
                    if (f.Reason == "UIA timeout" && total.ElapsedMilliseconds < cap) { win.Restart(); quick = 0; continue; }
                    throw new HandFail("error", "typed " + ctx.Sent + " chars but cannot read back: " + f.Reason, new J().Set("typed", ctx.Sent));
                }
                long took = total.ElapsedMilliseconds - t0;
                via = v;
                if (d == null) throw new HandFail("error", "typed " + ctx.Sent + " chars but cannot read back: no text pattern", new J().Set("typed", ctx.Sent));
                doc = d;
                nd = NormNl(doc);
                n = Anchored(nd, baseNd, tn, upto, out anchor);
                if (n >= upto) return doc;
                if (took > 100) { win.Restart(); quick = 0; } else quick++;
                if ((win.ElapsedMilliseconds >= 750 && quick >= 3) || total.ElapsedMilliseconds >= cap) break;
                Thread.Sleep(25);
            }
            J bad = FirstBad(nd, tn, upto, n, anchor);
            throw new HandFail("error", "readback mismatch at char " + (n + 1) + ": typed \"" + (string)bad.Get("expected") + "\", the document has \"" + (string)bad.Get("got") + "\"",
                new J().Set("typed", ctx.Sent).Set("matched", n).Set("firstBad", bad)
                    .Set("verified", new J().Set("how", (via ?? "no text pattern") + " read back at char " + ctx.Sent).Set("readback", Clip(doc, 2000))));
        }

        // After a stop: what the document holds, read within 1 s - until it shows
        // every char sent where the typing went in, or two QUICK reads (each under
        // 50 ms) 50 ms apart agree (it stopped growing; a stalled target blocks the
        // read, so two slow equal reads prove nothing). Read-only, after the keys
        // are up; it never masks the stop, never holds it past its 1000 ms, and a
        // failed read is reported, not thrown.
        static void StopReadback(ActCtx ctx, AutomationElement el, string tn, string baseNd, J into)
        {
            int sent = Math.Min(ctx.Sent, tn.Length);
            string doc = null, via = null, err = null;
            try
            {
                var sw = Stopwatch.StartNew();
                string prev = null;
                bool prevQuick = false;
                while (true)
                {
                    int left = 1000 - (int)sw.ElapsedMilliseconds;
                    if (left <= 0) break;
                    string d, v;
                    long t0 = sw.ElapsedMilliseconds;
                    try { d = ReadDoc(el, ctx.Root, left, out v); }
                    catch (HandFail f) { if (doc == null) err = f.Reason; break; }
                    bool isQuick = sw.ElapsedMilliseconds - t0 < 50;
                    if (d == null) { if (doc == null) err = "no text pattern"; break; }
                    doc = d; via = v;
                    int an;
                    if (Anchored(NormNl(d), baseNd, tn, sent, out an) >= sent) break;
                    if (prev != null && prev == d && isQuick && prevQuick) break;
                    prev = d; prevQuick = isQuick;
                    int nap = Math.Min(50, 1000 - (int)sw.ElapsedMilliseconds);
                    if (nap <= 0) break;
                    Thread.Sleep(nap);
                }
                if (doc == null)
                {
                    into.Set("prefix", new J().Set("typed", sent).Set("matched", null).Set("exact", null).Set("error", err ?? "no read back within 1000 ms"));
                    return;
                }
                string nd = NormNl(doc);
                int anchor;
                int n = Anchored(nd, baseNd, tn, sent, out anchor);
                into.Set("prefix", new J().Set("typed", sent).Set("matched", n).Set("exact", n == sent).Set("firstBad", FirstBad(nd, tn, sent, n, anchor)))
                    .Set("verified", new J().Set("how", (via ?? "no text pattern") + " read back after the stop").Set("readback", Clip(doc, 2000)));
            }
            catch (Exception e)
            {
                into.Set("prefix", new J().Set("typed", sent).Set("matched", null).Set("exact", null).Set("error", e.Message));
            }
        }

        static readonly Dictionary<string, ushort> KeyNames = BuildKeyNames();
        static Dictionary<string, ushort> BuildKeyNames()
        {
            var d = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase);
            for (char c = 'a'; c <= 'z'; c++) d[c.ToString()] = (ushort)char.ToUpperInvariant(c);
            for (char c = '0'; c <= '9'; c++) d[c.ToString()] = (ushort)c;
            for (int i = 1; i <= 24; i++) d["f" + i] = (ushort)(0x6F + i);
            d["enter"] = 0x0D; d["return"] = 0x0D; d["tab"] = 0x09; d["esc"] = 0x1B; d["escape"] = 0x1B; d["space"] = 0x20;
            d["backspace"] = 0x08; d["delete"] = 0x2E; d["del"] = 0x2E; d["insert"] = 0x2D; d["home"] = 0x24; d["end"] = 0x23;
            d["pageup"] = 0x21; d["pagedown"] = 0x22; d["up"] = 0x26; d["down"] = 0x28; d["left"] = 0x25; d["right"] = 0x27;
            return d;
        }

        // A chord such as ctrl+s, parsed and judged before the act does anything.
        // Chords that close, move, snap, switch or full-screen windows are refused by name.
        static Chord ParseChord(string keys)
        {
            var ch = new Chord(); var names = new List<string>();
            foreach (var raw in keys.ToLowerInvariant().Split(new[] { '+' }, StringSplitOptions.RemoveEmptyEntries))
            {
                string k = raw.Trim();
                if (k == "ctrl" || k == "control") { ch.Mods.Add(0x11); names.Add("ctrl"); }
                else if (k == "alt") { ch.Mods.Add(0x12); names.Add("alt"); }
                else if (k == "shift") { ch.Mods.Add(0x10); names.Add("shift"); }
                else if (k == "win" || k == "meta" || k == "cmd") throw Refuse("refused: would resize (win-key chords can move, snap or switch windows)");
                else
                {
                    ushort vk;
                    if (!KeyNames.TryGetValue(k, out vk)) throw Refuse("unknown key " + k);
                    if (ch.Key != 0) throw Refuse("one key per chord");
                    ch.Key = vk; names.Add(k);
                }
            }
            if (ch.Key == 0) throw Refuse("keys needs a key, e.g. ctrl+s");
            ch.Name = string.Join("+", names);
            bool ctrl = ch.Mods.Contains(0x11), alt = ch.Mods.Contains(0x12);
            ushort key = ch.Key;
            if ((alt && key == 0x73) || (ctrl && (key == 0x57 || key == 0x73))) throw Refuse("refused: not mine (that chord closes a window or tab)");
            if (alt && (key == 0x20 || key == 0x09 || key == 0x1B)) throw Refuse("refused: would resize (alt+" + names[names.Count - 1] + " moves or switches windows)");
            if (ctrl && key == 0x1B) throw Refuse("refused: would resize (ctrl+esc opens Start)");
            if (key == 0x7A) throw Refuse("refused: would resize (f11 toggles full screen)");
            if (alt && key == 0x0D) throw Refuse("refused: would resize (alt+enter toggles full screen)");
            return ch;
        }

        // The chord via scan codes: modifiers down, key down, key up, modifiers
        // up — each event through Inject (stop gate + foreground re-read). A throw
        // mid-chord leaves the down keys to Stopped() / CommandLoop's ReleaseAll.
        static void DoKeys(ActCtx ctx, Chord ch, J r)
        {
            var seq = new List<N.INPUT>();
            foreach (var m in ch.Mods) seq.Add(KeyScan(m, false));
            seq.Add(KeyScan(ch.Key, false)); seq.Add(KeyScan(ch.Key, true));
            for (int i = ch.Mods.Count - 1; i >= 0; i--) seq.Add(KeyScan(ch.Mods[i], true));
            for (int i = 0; i < seq.Count; i++)
            {
                currentStep = 3 + i;
                Inject(ctx, new[] { seq[i] }); ctx.Sent++;
                Thread.Sleep(15);
            }
            Thread.Sleep(150);
            Focus f = FocusState(ctx.Root);
            r.Set("keys", ch.Name).Set("verified", new J().Set("how", "caller-specified (keys have no generic readback); foreground + focus re-read").Set("readback", FocusJson(f)));
        }

        /* ------------------------------------------------ notepad + tabs -- */

        static List<KeyValuePair<IntPtr, bool>> NotepadWindows()
        {
            var r = new List<KeyValuePair<IntPtr, bool>>();
            var hs = TopWindows(delegate(IntPtr hw) { return N.GetAncestor(hw, N.GA_ROOTOWNER) == hw; });
            foreach (var h in hs)
            {
                Win w = Describe(h);
                if (IsNotepad(w)) r.Add(new KeyValuePair<IntPtr, bool>(h, N.IsIconic(h)));
            }
            return r;
        }

        static List<string> TabNames(IntPtr h)
        {
            return Uia<List<string>>(delegate
            {
                var names = new List<string>();
                var tabs = AutomationElement.FromHandle(h).FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem));
                foreach (AutomationElement t in tabs) names.Add(t.Current.Name ?? "");
                return names;
            }, 5000);
        }

        // Store Notepad 11.2607 names each TabItem "<file name>. Unmodified." or
        // "<file name>. Modified." (class ListViewItem, SelectionItem pattern, depth 5
        // under the window, inside the TabView "Tabs"). Measured on Workstation 2026-10-02:
        // "hand-proof-20261002-154842.txt. Unmodified.", "claude --dangerously-skip-permissio.txt. Modified.",
        // "sample dashboard. Modified.". An exact-name match never sees them, so every
        // tab lookup by name comes through here: after a leading '*', ' ' or '●',
        // `have` equals tabName, or starts with it immediately followed by '.', ' '
        // or ',' (a title "<file> - Notepad" passes too; "<file>2 - Notepad" does not).
        static bool SameTabName(string tabName, string have)
        {
            if (string.IsNullOrEmpty(tabName) || have == null) return false;
            string t = have.TrimStart('*', ' ', (char)0x25CF);
            if (t == tabName) return true;
            if (t.Length <= tabName.Length || !t.StartsWith(tabName, StringComparison.Ordinal)) return false;
            char next = t[tabName.Length];
            if (next == ' ' || next == ',') return true;
            // A '.' counts only as Notepad's ". Unmodified." / ". Modified." separator
            // (or a bare trailing '.'), never as the start of a longer extension —
            // "<file>.bak" is a different file, not this tab.
            return next == '.' && (t.Length == tabName.Length + 1 || t[tabName.Length + 1] == ' ');
        }

        // "<file>. Modified." until Notepad has saved it, "<file>. Unmodified." after.
        static bool TabSaysModified(string uiaName)
        {
            string n = (uiaName ?? "").TrimEnd();
            return n.EndsWith("Modified.", StringComparison.OrdinalIgnoreCase) && !n.EndsWith("Unmodified.", StringComparison.OrdinalIgnoreCase);
        }

        // The first TabItem under root whose Name passes SameTabName — never an
        // exact NameProperty condition, which cannot match "<file>. Unmodified.".
        static AutomationElement FindTab(IntPtr root, string tabName)
        {
            var tabs = AutomationElement.FromHandle(root).FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem));
            foreach (AutomationElement t in tabs)
            {
                string nm;
                try { nm = t.Current.Name; } catch (ElementNotAvailableException) { continue; }
                if (SameTabName(tabName, nm ?? "")) return t;
            }
            return null;
        }

        // Opens the hand's OWN file as a new Notepad tab and finds that tab by its
        // file name (SameTabName — the TabItem reads "<file>. Unmodified.").
        // A tab that already carries the name is never adopted.
        // Only the proof's own scratch file: a tab that joins ownTabs is trusted
        // by every Notepad act rule, so it may never hold one of Lenny's files.
        // The hand runs elevated, so notepad.exe normally comes up as the hand's
        // OWN elevated instance (a new window and process — measured 2026-10-02),
        // never a tab in Lenny's Medium Notepad; a second open-notepad while that
        // instance lives adds a tab to it. wasMinimized is true only when the tab
        // landed in a window that was already there, minimized.
        // The proof file a command may touch, by name and folder: an absolute
        // path, named hand-proof-<ts>.txt, directly in the scratch folder, there,
        // and not a link. Returns the full path; every miss is a named refusal.
        // `what` completes "refused: not mine (<what> only the Watcher's own proof file, ...)".
        static string ProofFile(string path, string what)
        {
            if (string.IsNullOrEmpty(path) || !Path.IsPathRooted(path)) throw Refuse("path not absolute");
            path = Path.GetFullPath(path);
            string scratch = Path.GetFullPath(scratchDir).TrimEnd('\\');
            if (!ProofName.IsMatch(Path.GetFileName(path)))
                throw Refuse("refused: not mine (" + what + " only the Watcher's own proof file, hand-proof-<ts>.txt)");
            if (!string.Equals((Path.GetDirectoryName(path) ?? "").TrimEnd('\\'), scratch, StringComparison.OrdinalIgnoreCase))
                throw Refuse("refused: not mine (the file is not in the scratch folder " + scratch + ")");
            if (!File.Exists(path)) throw Refuse("file missing");
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) throw Refuse("refused: not mine (the file is a link)");
            return path;
        }

        static J CmdOpenNotepad(int gen, Dictionary<string, object> p)
        {
            var sw = Stopwatch.StartNew();
            string path = ProofFile(S(p, "path"), "open-notepad opens");
            string tabName = Path.GetFileName(path);
            var before = NotepadWindows();
            var beforeSet = new HashSet<IntPtr>();
            foreach (var nw in before)
            {
                beforeSet.Add(nw.Key);
                foreach (var n in TabNames(nw.Key))
                    if (SameTabName(tabName, n)) throw Refuse("tab already exists: " + n);
            }
            // CreateProcess with bInheritHandles=false: the stdio pipes to the
            // bridge must never leak into Notepad (node would wait on them).
            string exe = Path.Combine(Environment.SystemDirectory, "notepad.exe");
            var si = new N.STARTUPINFO(); si.cb = Marshal.SizeOf(typeof(N.STARTUPINFO));
            N.PROCESS_INFORMATION pi;
            if (!Live(gen)) return Stopped();
            if (!N.CreateProcess(exe, new StringBuilder("\"" + exe + "\" \"" + path + "\""), IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, null, ref si, out pi))
                throw new HandFail("error", "notepad.exe did not start (err " + Marshal.GetLastWin32Error() + ")");
            N.CloseHandle(pi.hThread); N.CloseHandle(pi.hProcess);
            IntPtr found = IntPtr.Zero; List<string> foundTabs = null; string foundName = null;
            var until = Stopwatch.StartNew();
            while (until.ElapsedMilliseconds < 5000 && found == IntPtr.Zero)
            {
                Thread.Sleep(150);
                // A Notepad window that was not there before the launch is polled
                // first: it is normally where the tab is (the hand's own instance).
                var now = NotepadWindows();
                var order = new List<IntPtr>();
                foreach (var nw in now) if (!beforeSet.Contains(nw.Key)) order.Add(nw.Key);
                foreach (var nw in now) if (beforeSet.Contains(nw.Key)) order.Add(nw.Key);
                foreach (var h in order)
                {
                    List<string> names;
                    try { names = TabNames(h); } catch (HandFail) { continue; }
                    foreach (var n in names) if (SameTabName(tabName, n)) { foundName = n; break; }
                    if (foundName != null) { found = h; foundTabs = names; break; }
                }
            }
            if (found == IntPtr.Zero) throw Refuse("notepad did not open the tab in 5 s");
            bool wasMin = false;
            foreach (var b in before) if (b.Key == found) wasMin = b.Value;
            Win w = Describe(found);
            // Its process, pinned for later: pid + start time name this one Notepad
            // for its whole life (stale-entry eviction, close-leftover), and its
            // integrity level says whose it is (the hand's elevated one is High).
            string pidStart = ProcessStart(w.Pid), notepadIl = ProcessIl(w.Pid);
            var own = new OwnTab { Hwnd = found, Pid = w.Pid, TabName = tabName, Path = path, WasMinimized = wasMin, At = Now(), PidStart = pidStart, Il = notepadIl };
            lock (ownTabs) ownTabs.Add(own);
            // The window's other tabs (Lenny's, or an earlier own tab), by their raw UIA names.
            var others = new List<string>();
            foreach (var n in foundTabs) if (!SameTabName(tabName, n)) others.Add(n);
            return Ok().Set("hwnd", found.ToInt64()).Set("pid", w.Pid).Set("exe", w.Exe).Set("tabName", tabName).Set("tabUiaName", foundName)
                .Set("newWindow", !beforeSet.Contains(found)).Set("wasMinimized", wasMin).Set("otherTabs", others).Set("ms", sw.ElapsedMilliseconds)
                .Set("pidStart", pidStart).Set("notepadIl", notepadIl);
        }

        static J CmdCloseOwnTab(int gen, Dictionary<string, object> p)
        {
            long hv = L(p, "hwnd", 0);
            IntPtr root = hv == 0 ? IntPtr.Zero : Root(new IntPtr(hv));
            string tabName = S(p, "tabName") ?? "";
            bool restoreMin = B(p, "restoreMinimized", false);
            // Stale entries go first: a tab whose window is gone, or whose Notepad
            // is no longer the process that opened it (pid/start), is not trusted.
            var dropped = PruneOwnTabs();
            OwnTab own = null;
            lock (ownTabs) foreach (var t in ownTabs) if (t.Hwnd == root && SameTabName(t.TabName, tabName)) own = t;
            if (own == null)
            {
                foreach (var d in dropped)
                    if (d.Key.Hwnd == root && SameTabName(d.Key.TabName, tabName))
                        throw Refuse(d.Value == "window gone" ? "tab not found" : "that is not my tab (its Notepad is not the one that opened it: pid/start differ)");
                throw Refuse("that is not my tab");
            }
            if (!N.IsWindow(root)) throw Refuse("tab not found");
            J c = CloseTabCore(gen, root, own.TabName, own.Path, null, "close-own-tab");
            if (c == null) return Stopped();
            lock (ownTabs) ownTabs.Remove(own);
            // The single allowed window-state change: put back what opening the tab changed.
            // After a stop nothing more moves: the window is left as it is.
            bool restored = false, live2 = Live(gen);
            if (restoreMin && own.WasMinimized && N.IsWindow(root) && live2)
            {
                if (!N.IsIconic(root)) N.ShowWindow(root, N.SW_MINIMIZE);
                Thread.Sleep(150);
                restored = N.IsIconic(root);
            }
            // Closing the last tab of the hand's own elevated instance closes that window (windowGone).
            return Ok().Set("closed", true).Set("restored", restored).Set("restoreSkipped", restoreMin && own.WasMinimized && !live2 ? "stopped by you — window left as it is" : null).Set("windowGone", !N.IsWindow(root))
                .Set("tabUiaName", c.Get("tabUiaName")).Set("verified", c.Get("verified"));
        }

        // The one way a tab of the hand's is closed, shared by close-own-tab and
        // close-leftover. In order: select THAT tab (SelectionItem on it only), the
        // title must then name it, the title has no '*', the tab does not say
        // "Modified.", the document is read and equals the file on disk, then the
        // close button INSIDE that TabItem is invoked and the tab is re-read gone.
        // Anything unreadable counts as unsaved. diskBytes, when given, are the
        // exact bytes the caller already checked (close-leftover's hash), so the
        // document is compared with those same bytes. Returns null after a stop
        // (the caller answers Stopped()), else {closed, windowGone, tabUiaName, verified}.
        static J CloseTabCore(int gen, IntPtr root, string tabName, string path, byte[] diskBytes, string cmd)
        {
            inFlight = true; touchStopped = false; currentStep = 1;
            var live = new ActCtx { Gen = gen, Root = root };
            // Bring its OWN tab to the front (SelectionItem on that tab only), so
            // the title and the document are that tab's when judging dirty.
            var selGate = new SendGate(delegate { Guard(live); });
            bool selected = Uia<bool>(delegate
            {
                var tab = FindTab(root, tabName);
                if (tab == null) throw Refuse("tab not found");
                object pat;
                if (tab.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat) && !((SelectionItemPattern)pat).Current.IsSelected)
                { selGate.Go(); ((SelectionItemPattern)pat).Select(); Thread.Sleep(250); }
                return tab.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat) && ((SelectionItemPattern)pat).Current.IsSelected;
            }, 6000, selGate, "select of its own tab sent (not closing)");
            if (!Live(gen)) return null;
            currentStep = 2;
            string title = Title(root);
            if (!selected || !SameTabName(tabName, title)) throw Refuse("tab is dirty (*) — cannot confirm it is saved (it is not the active tab)");
            if (title.TrimStart().StartsWith("*")) throw Refuse("tab is dirty (*)");
            // The tab says it too: Store Notepad names it "<file>. Modified." until
            // it is saved. Its Name is read fresh here; unreadable = unsaved.
            string tabUia = null;
            try { tabUia = Uia<string>(delegate { var tab = FindTab(root, tabName); return tab == null ? null : tab.Current.Name; }, 3000); }
            catch (HandFail f) { Log(cmd + ": tab name read failed: " + f.Reason); }
            if (tabUia == null) throw Refuse("tab is dirty (Modified) — cannot confirm it is saved (its tab name could not be read)");
            if (TabSaysModified(tabUia)) throw Refuse("tab is dirty (Modified)");
            // Belt and braces, failing closed: the document must be READ and must
            // equal the file on disk; anything unreadable is treated as unsaved.
            string disk = null;
            try { disk = diskBytes != null ? TextOf(diskBytes) : File.ReadAllText(path); } catch (Exception e) { Log(cmd + ": disk read failed: " + e.Message); }
            string doc = Uia<string>(delegate
            {
                var de = FirstOf(AutomationElement.FromHandle(root), ControlType.Document);
                string via; return de == null ? null : ReadAllText(de, out via);
            }, 5000);
            if (disk == null || doc == null)
                throw Refuse("tab is dirty (*) — cannot confirm it is saved (" + (disk == null ? "the file on disk" : "the document") + " could not be read)");
            if (!SameText(disk, doc)) throw Refuse("tab is dirty (*) — the document differs from the file on disk");
            currentStep = 3;
            // Right before the Invoke: no stop since the command began, and the
            // active tab is still exactly this one (Guard re-reads the title).
            var closeCtx = new ActCtx { Gen = gen, Root = root, Notepad = true, Tab = tabName };
            var closeGate = new SendGate(delegate { Guard(closeCtx); });
            Uia<bool>(delegate
            {
                var tab = FindTab(root, tabName);
                if (tab == null) throw Refuse("tab not found");
                AutomationElement btn = null;
                foreach (AutomationElement b in tab.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button)))
                {
                    string nm = b.Current.Name ?? "", aid = b.Current.AutomationId ?? "";
                    if (nm.IndexOf("close", StringComparison.OrdinalIgnoreCase) >= 0 || aid.IndexOf("close", StringComparison.OrdinalIgnoreCase) >= 0) { btn = b; break; }
                }
                if (btn == null) throw Refuse("close button not found on that tab");
                object pat;
                if (!btn.TryGetCurrentPattern(InvokePattern.Pattern, out pat)) throw Refuse("close button has no invoke pattern");
                closeGate.Go();
                ((InvokePattern)pat).Invoke();
                return true;
            }, 6000, closeGate, "close of its own tab sent");
            currentStep = 4;
            bool gone = false;
            var until = Stopwatch.StartNew();
            while (until.ElapsedMilliseconds < 3000)
            {
                Thread.Sleep(150);
                if (!N.IsWindow(root)) { gone = true; break; }
                bool present;
                try { present = Uia<bool>(delegate { return FindTab(root, tabName) != null; }, 3000); } catch (HandFail) { present = true; }
                if (!present) { gone = true; break; }
            }
            if (!gone) Mismatch("tab gone", "tab still present", "TabItem re-read after Invoke on its close button");
            return new J().Set("closed", true).Set("windowGone", !N.IsWindow(root)).Set("tabUiaName", tabUia)
                .Set("verified", new J().Set("how", "TabItem re-read after Invoke on its close button").Set("readback", "tab gone"));
        }

        // The file's text exactly as File.ReadAllText would decode those bytes
        // (UTF-8 default, byte-order mark honoured).
        static string TextOf(byte[] bytes)
        {
            using (var r = new StreamReader(new MemoryStream(bytes), Encoding.UTF8, true)) return r.ReadToEnd();
        }

        static string Sha256Hex(byte[] bytes)
        {
            using (var h = SHA256.Create())
            {
                var sb = new StringBuilder(64);
                foreach (byte b in h.ComputeHash(bytes)) sb.Append(b.ToString("x2", CultureInfo.InvariantCulture));
                return sb.ToString();
            }
        }

        // A raw TabItem name that is a proof tab -> its file name ("hand-proof-<ts>.txt"),
        // else null. After a leading '*', ' ' or '●' the name is cut at its first
        // ".txt"; the cut must be a proof name and the raw name must be that tab
        // (SameTabName: "<file>. Unmodified." passes, "<file>.txt.bak" does not).
        static string ProofTabName(string raw)
        {
            if (raw == null) return null;
            string t = raw.TrimStart('*', ' ', (char)0x25CF);
            int i = t.IndexOf(".txt", StringComparison.OrdinalIgnoreCase);
            if (i < 0) return null;
            string cut = t.Substring(0, i + 4);
            return ProofName.IsMatch(cut) && SameTabName(cut, raw) ? cut : null;
        }

        // notepad-tabs — read only. One row per Notepad window: its process (pid,
        // start time, integrity level), whether it is minimized, and the proof
        // tabs in it (raw name, file name, Modified, whether this hand opened it
        // in this life). Lenny's own tabs are never named, only counted. A window
        // read with no tab at all carries error "tabs unreadable: no tabs read".
        // No Select, no Invoke, no focus or window-state change.
        static J CmdNotepadTabs()
        {
            var sw = Stopwatch.StartNew();
            PruneOwnTabs();
            var rows = new List<J>();
            foreach (var nw in NotepadWindows())
            {
                IntPtr h = nw.Key;
                uint pid; N.GetWindowThreadProcessId(h, out pid);
                var row = new J().Set("hwnd", h.ToInt64()).Set("pid", pid).Set("pidStart", ProcessStart(pid)).Set("il", ProcessIl(pid)).Set("minimized", nw.Value);
                var proofTabs = new List<J>();
                int others = 0;
                string err = null;
                List<string> names = null;
                try { names = TabNames(h); } catch (HandFail f) { err = "tabs unreadable: " + f.Reason; }
                // Every real Notepad window has at least one tab: a read that finds
                // none (the XAML tree not ready yet, a window closing, a pruned UIA
                // tree) is a window that could not be read, never an empty one —
                // node would otherwise take it as "checked, nothing there".
                if (err == null && (names == null || names.Count == 0)) err = "tabs unreadable: no tabs read";
                if (names != null)
                    foreach (var raw in names)
                    {
                        string cut = ProofTabName(raw);
                        if (cut == null) { others++; continue; }
                        bool own = false;
                        lock (ownTabs) foreach (var t in ownTabs) if (t.Hwnd == h && SameTabName(t.TabName, raw)) own = true;
                        bool modified = TabSaysModified(raw) || raw.TrimStart().StartsWith("*");
                        proofTabs.Add(new J().Set("name", raw).Set("tabName", cut).Set("modified", modified).Set("own", own));
                    }
                row.Set("proofTabs", proofTabs).Set("otherTabCount", others);
                if (err != null) row.Set("error", err);
                rows.Add(row);
            }
            return Ok().Set("windows", rows).Set("ms", sw.ElapsedMilliseconds);
        }

        // close-leftover — closes ONE earlier tab of the Watcher's, on Lenny's tap
        // only (lib/hand.js closeLeftover). The bridge's ledger is never trusted:
        // the exe re-proves every check itself, in this order, failing closed,
        // and nothing on screen changes before check 4.
        //   1. name + folder: the file is the Watcher's own proof file (ProofFile)
        //      and the tab carries exactly that file's name;
        //   2. same pid + start: the window is a top-level Notepad window of that
        //      pid, and that process started when the ledger says it did;
        //   3. its own elevated instance: that Notepad runs at High (Lenny's is
        //      Medium, so a wrong ledger can never reach his);
        //   5. hash: SHA-256 of the file's bytes is the one the Watcher recorded
        //      after its last confirmed save (checked before any UI change);
        //   4. unmodified AND document == disk: CloseTabCore, against those bytes.
        // Never restores or minimizes anything.
        static J CmdCloseLeftover(int gen, Dictionary<string, object> p)
        {
            // 1. name + folder
            string path = ProofFile(S(p, "path"), "close-leftover closes");
            string tabName = S(p, "tabName") ?? "";
            if (!string.Equals(Path.GetFileName(path), tabName, StringComparison.Ordinal))
                throw Refuse("refused: not mine (the tab name is not the proof file's name)");
            // 2. same pid + start
            long hv = L(p, "hwnd", 0), pidWant = L(p, "pid", 0);
            string startWant = S(p, "pidStart");
            IntPtr h = new IntPtr(hv);
            if (hv == 0 || !N.IsWindow(h)) throw Refuse("not the Notepad it opened (window gone)");
            if (Root(h) != h) throw Refuse("not the Notepad it opened (not a top-level window)");
            Win w = Describe(h);
            if (!IsNotepad(w)) throw Refuse("not the Notepad it opened (not a Notepad window)");
            string startNow = ProcessStart(w.Pid);
            if (pidWant <= 0 || w.Pid != (ulong)pidWant || string.IsNullOrEmpty(startWant) || startNow == null || startNow != startWant)
                throw Refuse("not the Notepad it opened (pid/start differ)");
            // 3. its own elevated instance
            string nil = ProcessIl(w.Pid);
            if (nil != "High") throw Refuse("that Notepad is not the Watcher's (integrity " + (nil ?? "unreadable") + ")");
            // 5. hash, before anything on screen changes
            string shaWant = (S(p, "sha256") ?? "").Trim().ToLowerInvariant();
            if (shaWant.Length != 64) throw Refuse("refused: no file hash to check against");
            byte[] bytes;
            try { bytes = File.ReadAllBytes(path); }
            catch (Exception e) { throw Refuse("the file could not be read: " + e.Message); }
            if (Sha256Hex(bytes) != shaWant) throw Refuse("the file changed since the Watcher saved it");
            if (!Live(gen)) return Stopped();
            // 4. unmodified AND document == disk, then the close itself
            J c = CloseTabCore(gen, h, tabName, path, bytes, "close-leftover");
            if (c == null) return Stopped();
            lock (ownTabs) ownTabs.RemoveAll(delegate(OwnTab t) { return t.Hwnd == h && SameTabName(t.TabName, tabName); });
            return Ok().Set("closed", true).Set("windowGone", c.Get("windowGone")).Set("tabUiaName", c.Get("tabUiaName")).Set("verified", c.Get("verified"));
        }
    }
}
