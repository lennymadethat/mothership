// operator-launch.cs — slice 4.0 de-elevation LAUNCH PROBE (zero model turns).
//
// Lenny's own tool on Lenny's own machine. A thin HIGH child of the elevated
// bridge (lib/operator/launch.js builds + runs it; never at boot), it measures
// which Windows token route can create a MEDIUM, non-elevated, session-1 child
// with a working inherited-stdio round trip — so a later slice (4.1–4.3) can
// hold a real `claude -p` at Medium. This file is the PROBE only: it launches
// nothing but a fixed, harmless diagnostic child and prints one JSON document.
//
// Design of record: tech-design.md D1 / §2.2 / §3 (4.0) / §2.14, and
// a-low-launch-mechanics.md (the measurement plan). Build sibling of hand.cs:
// on-box csc, /target:exe, NO manifest and never requireAdministrator, so it
// runs as the High child of the bridge (never self-elevates). References
// System.dll only — no GAC, no UIAutomation, no screen work.
//
// Two modes, and NOTHING ELSE runs a child:
//   --selfcheck  prints the host{...} block (pid, il, sessionId, privileges)
//                plus exeSha256 + at. Spawns nothing. The only mode that is
//                safe to run from a non-elevated shell as a dry check.
//   --probe      runs the ladder (b2 → b3 → b1, then the unprobed route-a
//                marker), each with the fixed child below and a 10 s per-
//                candidate kill, and prints the full { candidates, host,
//                exeSha256, at } document. The winner is chosen by the caller
//                (op.probe's gate), never here.
//
// The probe child is FIXED and is never claude:
//   C:\Windows\System32\cmd.exe /c echo PROBE-OK && C:\Windows\System32\whoami.exe /groups /fo csv
// Its env is scrubbed (no CLAUDE*, no vendor API key: ANTHROPIC / OPENAI /
// CODEX / XAI / GEMINI / GOOGLE _API_KEY — slice 9.0), MOTHERSHIP_BRIDGE=1,
// CREATE_UNICODE_ENVIRONMENT. Each child is created SUSPENDED inside a
// KILL_ON_JOB_CLOSE Job Object, measured, resumed, read, then torn down with
// the job so neither cmd nor its whoami grandchild can be left orphaned.
//
// The ladder DROPS privilege (CreateRestrictedToken LUA_TOKEN at Medium, a
// shell-token de-elevation, the UAC-split linked token) — it never escalates.
// Every failure is reported by its API name and Win32 error, never swallowed.
using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace MothershipOperatorLaunch
{
    /* ------------------------------------------------------------ Win32 -- */

    static class N
    {
        // Token access rights.
        public const uint TOKEN_QUERY = 0x0008, TOKEN_DUPLICATE = 0x0002, TOKEN_ASSIGN_PRIMARY = 0x0001,
            TOKEN_ADJUST_DEFAULT = 0x0080, TOKEN_ADJUST_PRIVILEGES = 0x0020;
        public const uint MAXIMUM_ALLOWED = 0x02000000;
        // TOKEN_INFORMATION_CLASS values used here.
        public const int TokenElevationType = 18, TokenLinkedToken = 19, TokenStatistics = 10,
            TokenIntegrityLevel = 25, TokenPrivileges = 3;
        public const uint LUA_TOKEN = 0x4;                 // CreateRestrictedToken flag
        public const uint SE_GROUP_INTEGRITY = 0x00000020;
        public const int SecurityImpersonation = 2, TokenPrimary = 1;
        // CreateProcess flags.
        public const uint CREATE_SUSPENDED = 0x00000004, CREATE_UNICODE_ENVIRONMENT = 0x00000400,
            CREATE_NO_WINDOW = 0x08000000;
        public const uint STARTF_USESTDHANDLES = 0x00000100;
        public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        public const uint HANDLE_FLAG_INHERIT = 0x1;
        public const uint WAIT_OBJECT_0 = 0x0;
        public const int JobObjectExtendedLimitInformation = 9;
        public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        public const uint TH32CS_SNAPPROCESS = 0x00000002;
        public static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFO
        {
            public int cb; public string lpReserved, lpDesktop, lpTitle;
            public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
            public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
        }
        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
        [StructLayout(LayoutKind.Sequential)]
        public struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }
        [StructLayout(LayoutKind.Sequential)]
        public struct LUID { public uint LowPart; public int HighPart; }
        [StructLayout(LayoutKind.Sequential)]
        public struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }
        [StructLayout(LayoutKind.Sequential)]
        public struct TOKEN_MANDATORY_LABEL { public SID_AND_ATTRIBUTES Label; }
        [StructLayout(LayoutKind.Sequential)]
        public struct SID_IDENTIFIER_AUTHORITY { [MarshalAs(UnmanagedType.ByValArray, SizeConst = 6)] public byte[] Value; }
        [StructLayout(LayoutKind.Sequential)]
        public struct IO_COUNTERS { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit;
            public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
        }
        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
        }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct PROCESSENTRY32
        {
            public uint dwSize, cntUsage, th32ProcessID; public IntPtr th32DefaultHeapID;
            public uint th32ModuleID, cntThreads, th32ParentProcessID; public int pcPriClassBase;
            public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
        }

        [DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll")] public static extern int GetCurrentProcessId();
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool ProcessIdToSessionId(uint pid, out uint sid);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CreatePipe(out IntPtr read, out IntPtr write, ref SECURITY_ATTRIBUTES sa, int size);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool TerminateProcess(IntPtr h, uint code);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern uint WaitForSingleObject(IntPtr h, uint ms);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern uint ResumeThread(IntPtr h);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr CreateJobObject(IntPtr sa, string name);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr buf, int len);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32FirstW")] public static extern bool Process32First(IntPtr snap, ref PROCESSENTRY32 pe);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32NextW")] public static extern bool Process32Next(IntPtr snap, ref PROCESSENTRY32 pe);

        [DllImport("advapi32.dll", SetLastError = true)] public static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr tok);
        [DllImport("advapi32.dll", SetLastError = true)] public static extern bool GetTokenInformation(IntPtr tok, int cls, IntPtr buf, int len, out int ret);
        [DllImport("advapi32.dll", SetLastError = true)] public static extern bool SetTokenInformation(IntPtr tok, int cls, IntPtr buf, int len);
        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool CreateRestrictedToken(IntPtr existing, uint flags, uint disableSidCount, IntPtr sidsToDisable,
            uint deletePrivCount, IntPtr privsToDelete, uint restrictedSidCount, IntPtr sidsToRestrict, out IntPtr newTok);
        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool DuplicateTokenEx(IntPtr existing, uint access, IntPtr attrs, int impLevel, int tokType, out IntPtr newTok);
        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool CreateProcessAsUser(IntPtr tok, string app, StringBuilder cmd, IntPtr pa, IntPtr ta,
            bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool CreateProcessWithTokenW(IntPtr tok, uint logonFlags, string app, StringBuilder cmd,
            uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool AllocateAndInitializeSid(ref SID_IDENTIFIER_AUTHORITY auth, byte subAuthCount,
            int sa0, int sa1, int sa2, int sa3, int sa4, int sa5, int sa6, int sa7, out IntPtr sid);
        [DllImport("advapi32.dll")] public static extern IntPtr FreeSid(IntPtr sid);
        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool LookupPrivilegeValue(string system, string name, out LUID luid);
        [DllImport("advapi32.dll")] public static extern IntPtr GetSidSubAuthority(IntPtr sid, uint i);
        [DllImport("advapi32.dll")] public static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);

        [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);

        // --launch only: pass OUR OWN std handles (the pipes node gave the exe)
        // straight through to the Medium child, and relay its exit code.
        [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr GetStdHandle(int which);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetExitCodeProcess(IntPtr h, out uint code);
        public const int STD_INPUT_HANDLE = -10, STD_OUTPUT_HANDLE = -11, STD_ERROR_HANDLE = -12;
        public const uint INFINITE = 0xFFFFFFFF;
    }

    /* ------------------------------------------------------------- JSON -- */

    // An ordered JSON object so the document reads in the pinned field order.
    class J
    {
        public readonly List<KeyValuePair<string, object>> Items = new List<KeyValuePair<string, object>>();
        public J Add(string k, object v) { Items.Add(new KeyValuePair<string, object>(k, v)); return this; }
    }

    // A tiny hand-rolled writer: no third-party package, System.dll only.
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
            if (v is int || v is long || v is short || v is byte || v is uint || v is ushort)
            { sb.Append(Convert.ToInt64(v).ToString(CultureInfo.InvariantCulture)); return; }
            if (v is IEnumerable)
            {
                sb.Append('['); bool first = true;
                foreach (object o in (IEnumerable)v) { if (!first) sb.Append(','); first = false; W(sb, o); }
                sb.Append(']'); return;
            }
            Str(sb, Convert.ToString(v, CultureInfo.InvariantCulture));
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
                        if (c < 0x20 || c == (char)0x2028 || c == (char)0x2029) sb.Append("\\u").Append(((int)c).ToString("x4"));
                        else sb.Append(c);
                        break;
                }
            }
            sb.Append('"');
        }
    }

    /* ----------------------------------------------------------- probe -- */

    static class Program
    {
        const string Cmd = @"C:\Windows\System32\cmd.exe";
        const string Whoami = @"C:\Windows\System32\whoami.exe";
        // The ONE fixed child. Never claude. echo proves stdout; whoami /groups
        // gives the child's own mandatory-label integrity in CSV.
        static readonly string ChildCommand =
            "\"" + Cmd + "\" /c echo PROBE-OK && \"" + Whoami + "\" /groups /fo csv";
        const int PerCandidateKillMs = 10000;

        static int Main(string[] args)
        {
            string mode = args.Length > 0 ? args[0].Trim().ToLowerInvariant() : "";
            if (mode == "--selfcheck") { Emit(Json.Write(Document(false))); return 0; }
            if (mode == "--probe") { Emit(Json.Write(Document(true))); return 0; }
            if (mode == "--launch") { return LaunchHeld(args); }
            if (mode == "--help" || mode == "-h" || mode == "/?")
            {
                Console.Error.WriteLine("operator-launch.exe — slice 4.0/4.3 de-elevation launcher");
                Console.Error.WriteLine("  --selfcheck   print host token facts; spawn nothing");
                Console.Error.WriteLine("  --probe       run the b2/b3/b1 ladder (child = cmd+whoami); print JSON");
                Console.Error.WriteLine("  --launch --child-exe <p> [--cwd <p>] [--envfile <p>] -- <child args...>");
                Console.Error.WriteLine("                hold ONE Medium child (b3 shell token) on the exe's own");
                Console.Error.WriteLine("                stdio; print one RECEIPT line, then relay the child's exit code");
                Console.Error.WriteLine("  --help        this text");
                return 0;
            }
            Console.Error.WriteLine("operator-launch: unknown mode '" + mode + "'. Use --probe | --selfcheck | --launch | --help.");
            return 2;
        }

        // The whole document. selfcheck omits candidates and spawns nothing.
        static J Document(bool probe)
        {
            var doc = new J();
            if (probe)
            {
                var cands = new List<object>();
                cands.Add(RunCandidate("b2", 2));
                cands.Add(RunCandidate("b3", 3));
                cands.Add(RunCandidate("b1", 1));
                cands.Add(RouteAMarker());   // route a is the scheduled task — NOT probed by the exe
                doc.Add("candidates", cands);
            }
            doc.Add("host", Host());
            doc.Add("exeSha256", ExeSha());
            doc.Add("at", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture));
            return doc;
        }

        static void Emit(string s)
        {
            var enc = new UTF8Encoding(false);
            byte[] b = enc.GetBytes(s + "\n");
            using (var o = Console.OpenStandardOutput()) { o.Write(b, 0, b.Length); o.Flush(); }
        }

        /* --------------------------------------------------------- host -- */

        static J Host()
        {
            int pid = N.GetCurrentProcessId();
            string il = "unknown";
            var privs = new J();
            IntPtr tok;
            if (N.OpenProcessToken(N.GetCurrentProcess(), N.TOKEN_QUERY, out tok))
            {
                try
                {
                    string l = TokenIl(tok); if (l != null) il = l;
                    privs.Add("SeImpersonate", PrivHeld(tok, "SeImpersonatePrivilege"));
                    privs.Add("SeIncreaseQuota", PrivHeld(tok, "SeIncreaseQuotaPrivilege"));
                    privs.Add("SeAssignPrimaryToken", PrivHeld(tok, "SeAssignPrimaryTokenPrivilege"));
                    privs.Add("SeTcb", PrivHeld(tok, "SeTcbPrivilege"));
                }
                finally { N.CloseHandle(tok); }
            }
            else
            {
                privs.Add("SeImpersonate", false).Add("SeIncreaseQuota", false)
                     .Add("SeAssignPrimaryToken", false).Add("SeTcb", false);
            }
            uint sess; object sid = N.ProcessIdToSessionId((uint)pid, out sess) ? (object)(long)sess : null;
            return new J().Add("pid", (long)pid).Add("il", il).Add("sessionId", sid).Add("privileges", privs);
        }

        static J RouteAMarker()
        {
            // The Limited scheduled-task route is documented in D1 but is NOT
            // probed by this exe; the marker keeps a reader from mistaking its
            // absence for a failure.
            var row = new J();
            row.Add("name", "a").Add("attempted", false).Add("ok", false)
               .Add("childPid", null).Add("parentPid", null).Add("sessionId", null)
               .Add("integrity", null).Add("elevationType", null).Add("logonLuid", null)
               .Add("stdio", Stdio(0, 0, false, null)).Add("ms", 0L)
               .Add("error", new J().Add("api", null).Add("code", null).Add("message", "not probed here"));
            return row;
        }

        static J Stdio(long sent, long got, bool marker, string whoamiLevel)
        {
            return new J().Add("sentBytes", sent).Add("gotBytes", got).Add("marker", marker).Add("whoamiLevel", whoamiLevel);
        }

        /* ---------------------------------------------------- candidates -- */

        // One ladder rung: acquire the launch token, then launch + measure.
        // Any failure returns a row with ok:false and a named error; no throw
        // escapes (fails safe, D1).
        static J RunCandidate(string name, int kind)
        {
            var sw = Stopwatch.StartNew();
            string api = null; int code = 0; IntPtr launchTok = IntPtr.Zero;
            try
            {
                if (kind == 2) launchTok = AcquireB2(out api, out code);
                else if (kind == 3) launchTok = AcquireB3(out api, out code);
                else launchTok = AcquireB1(out api, out code);
            }
            catch (Exception e) { api = api ?? "token"; code = Marshal.GetHRForException(e); }

            if (launchTok == IntPtr.Zero)
                return FailRow(name, api ?? "token", code, sw.ElapsedMilliseconds);
            try { return LaunchAndMeasure(name, kind, launchTok, sw); }
            catch (Exception e) { return FailRow(name, "launch", Marshal.GetHRForException(e), sw.ElapsedMilliseconds); }
            finally { N.CloseHandle(launchTok); }
        }

        static J FailRow(string name, string api, int code, long ms)
        {
            var row = new J();
            row.Add("name", name).Add("attempted", true).Add("ok", false)
               .Add("childPid", null).Add("parentPid", null).Add("sessionId", null)
               .Add("integrity", null).Add("elevationType", null).Add("logonLuid", null)
               .Add("stdio", Stdio(0, 0, false, null)).Add("ms", ms).Add("error", Err(api, code));
            return row;
        }

        // b2 (base): a restricted (LUA_TOKEN) copy of our OWN token, dropped to
        // Medium integrity. Needs no special privilege (restricted child of the
        // caller's primary token) and keeps inherited pipes in the same session.
        static IntPtr AcquireB2(out string api, out int code)
        {
            api = null; code = 0;
            IntPtr self;
            if (!N.OpenProcessToken(N.GetCurrentProcess(),
                N.TOKEN_DUPLICATE | N.TOKEN_QUERY | N.TOKEN_ASSIGN_PRIMARY | N.TOKEN_ADJUST_DEFAULT, out self))
            { api = "OpenProcessToken"; code = Marshal.GetLastWin32Error(); return IntPtr.Zero; }
            try
            {
                IntPtr restricted;
                if (!N.CreateRestrictedToken(self, N.LUA_TOKEN, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, out restricted))
                { api = "CreateRestrictedToken"; code = Marshal.GetLastWin32Error(); return IntPtr.Zero; }
                if (!SetMedium(restricted, out api, out code)) { N.CloseHandle(restricted); return IntPtr.Zero; }
                return restricted;
            }
            finally { N.CloseHandle(self); }
        }

        // b3: the interactive shell's (explorer) Medium token, duplicated to a
        // primary token. Launched with CreateProcessWithTokenW (needs only
        // SeImpersonatePrivilege); its child is parented to the seclogon service.
        static IntPtr AcquireB3(out string api, out int code)
        {
            api = null; code = 0;
            IntPtr hwnd = N.GetShellWindow();
            if (hwnd == IntPtr.Zero) { api = "GetShellWindow"; code = 0; return IntPtr.Zero; }
            uint spid; N.GetWindowThreadProcessId(hwnd, out spid);
            IntPtr hProc = N.OpenProcess(N.PROCESS_QUERY_LIMITED_INFORMATION, false, spid);
            if (hProc == IntPtr.Zero) { api = "OpenProcess(shell)"; code = Marshal.GetLastWin32Error(); return IntPtr.Zero; }
            try
            {
                IntPtr shellTok;
                if (!N.OpenProcessToken(hProc, N.TOKEN_DUPLICATE | N.TOKEN_QUERY, out shellTok))
                { api = "OpenProcessToken(shell)"; code = Marshal.GetLastWin32Error(); return IntPtr.Zero; }
                try
                {
                    IntPtr dup;
                    if (!N.DuplicateTokenEx(shellTok, N.MAXIMUM_ALLOWED, IntPtr.Zero, N.SecurityImpersonation, N.TokenPrimary, out dup))
                    { api = "DuplicateTokenEx(shell)"; code = Marshal.GetLastWin32Error(); return IntPtr.Zero; }
                    return dup;
                }
                finally { N.CloseHandle(shellTok); }
            }
            finally { N.CloseHandle(hProc); }
        }

        // b1 (opportunistic): the UAC-split linked token. Expected to come back
        // identification-level without SeTcbPrivilege, so the DuplicateTokenEx
        // or the later CreateProcessAsUser fails (1314 PRIVILEGE_NOT_HELD) —
        // probed anyway because it is one query to settle on this exact box.
        static IntPtr AcquireB1(out string api, out int code)
        {
            api = null; code = 0;
            IntPtr self;
            if (!N.OpenProcessToken(N.GetCurrentProcess(), N.TOKEN_QUERY, out self))
            { api = "OpenProcessToken"; code = Marshal.GetLastWin32Error(); return IntPtr.Zero; }
            try
            {
                int len = IntPtr.Size;
                IntPtr buf = Marshal.AllocHGlobal(len);
                try
                {
                    int ret;
                    if (!N.GetTokenInformation(self, N.TokenLinkedToken, buf, len, out ret))
                    { api = "GetTokenInformation(TokenLinkedToken)"; code = Marshal.GetLastWin32Error(); return IntPtr.Zero; }
                    IntPtr linked = Marshal.ReadIntPtr(buf);
                    if (linked == IntPtr.Zero) { api = "TokenLinkedToken"; code = 0; return IntPtr.Zero; }
                    try
                    {
                        IntPtr dup;
                        if (!N.DuplicateTokenEx(linked, N.MAXIMUM_ALLOWED, IntPtr.Zero, N.SecurityImpersonation, N.TokenPrimary, out dup))
                        { api = "DuplicateTokenEx(linked)"; code = Marshal.GetLastWin32Error(); return IntPtr.Zero; }
                        return dup;
                    }
                    finally { N.CloseHandle(linked); }
                }
                finally { Marshal.FreeHGlobal(buf); }
            }
            finally { N.CloseHandle(self); }
        }

        // Drop a token to Medium integrity (S-1-16-8192).
        static bool SetMedium(IntPtr tok, out string api, out int code)
        {
            api = null; code = 0;
            var auth = new N.SID_IDENTIFIER_AUTHORITY { Value = new byte[] { 0, 0, 0, 0, 0, 16 } };   // SECURITY_MANDATORY_LABEL_AUTHORITY
            IntPtr sid;
            if (!N.AllocateAndInitializeSid(ref auth, 1, 0x2000 /*MEDIUM RID*/, 0, 0, 0, 0, 0, 0, 0, out sid))
            { api = "AllocateAndInitializeSid"; code = Marshal.GetLastWin32Error(); return false; }
            try
            {
                var tml = new N.TOKEN_MANDATORY_LABEL();
                tml.Label.Sid = sid; tml.Label.Attributes = N.SE_GROUP_INTEGRITY;
                int size = Marshal.SizeOf(typeof(N.TOKEN_MANDATORY_LABEL));
                IntPtr p = Marshal.AllocHGlobal(size);
                try
                {
                    Marshal.StructureToPtr(tml, p, false);
                    if (!N.SetTokenInformation(tok, N.TokenIntegrityLevel, p, size))
                    { api = "SetTokenInformation(TokenIntegrityLevel)"; code = Marshal.GetLastWin32Error(); return false; }
                    return true;
                }
                finally { Marshal.FreeHGlobal(p); }
            }
            finally { N.FreeSid(sid); }
        }

        /* ------------------------------------------------ launch + read -- */

        static J LaunchAndMeasure(string name, int kind, IntPtr launchTok, Stopwatch sw)
        {
            IntPtr outRead = IntPtr.Zero, outWrite = IntPtr.Zero, inRead = IntPtr.Zero, inWrite = IntPtr.Zero;
            IntPtr job = IntPtr.Zero, env = IntPtr.Zero;
            var pi = new N.PROCESS_INFORMATION();
            bool launched = false;
            bool jobAssigned = false;
            try
            {
                var sa = new N.SECURITY_ATTRIBUTES();
                sa.nLength = Marshal.SizeOf(typeof(N.SECURITY_ATTRIBUTES)); sa.bInheritHandle = 1;
                if (!N.CreatePipe(out outRead, out outWrite, ref sa, 0))
                    return FailRow(name, "CreatePipe(out)", Marshal.GetLastWin32Error(), sw.ElapsedMilliseconds);
                N.SetHandleInformation(outRead, N.HANDLE_FLAG_INHERIT, 0);          // our read end: not inherited
                if (!N.CreatePipe(out inRead, out inWrite, ref sa, 0))
                    return FailRow(name, "CreatePipe(in)", Marshal.GetLastWin32Error(), sw.ElapsedMilliseconds);
                N.SetHandleInformation(inWrite, N.HANDLE_FLAG_INHERIT, 0);          // our write end: not inherited

                var si = new N.STARTUPINFO();
                si.cb = Marshal.SizeOf(typeof(N.STARTUPINFO));
                si.dwFlags = (int)N.STARTF_USESTDHANDLES;
                si.hStdInput = inRead; si.hStdOutput = outWrite; si.hStdError = outWrite;

                job = MakeKillOnCloseJob();
                env = BuildScrubbedEnv();
                uint flags = N.CREATE_SUSPENDED | N.CREATE_UNICODE_ENVIRONMENT | N.CREATE_NO_WINDOW;
                var cmdLine = new StringBuilder(ChildCommand);
                string cwd = Environment.GetEnvironmentVariable("SystemRoot") ?? @"C:\Windows";

                bool ok;
                string api;
                if (kind == 3)
                {
                    ok = N.CreateProcessWithTokenW(launchTok, 0, Cmd, cmdLine, flags, env, cwd, ref si, out pi);
                    api = "CreateProcessWithTokenW";
                }
                else
                {
                    ok = N.CreateProcessAsUser(launchTok, Cmd, cmdLine, IntPtr.Zero, IntPtr.Zero, true, flags, env, cwd, ref si, out pi);
                    api = "CreateProcessAsUser";
                }
                if (!ok) return FailRow(name, api, Marshal.GetLastWin32Error(), sw.ElapsedMilliseconds);
                launched = true;

                // Assign BEFORE resume so the whole tree (cmd + its whoami
                // grandchild) is reaped when the job closes. The BOOL is checked
                // (F4): a failed assign leaves the grandchild outside the job, so
                // we note it on the row and fall back to a pid-tree kill.
                string jobWarn = null;
                if (job != IntPtr.Zero)
                {
                    jobAssigned = N.AssignProcessToJobObject(job, pi.hProcess);
                    if (!jobAssigned)
                        jobWarn = "AssignProcessToJobObject failed (" + Marshal.GetLastWin32Error()
                                + "): child not in the kill-on-close job; teardown falls back to a pid-tree terminate";
                }
                else
                {
                    jobWarn = "no job object: teardown falls back to a pid-tree terminate";
                }

                // Read the child's token + topology while it is still suspended
                // (race-free). integrity itself comes from whoami below (D1).
                string elevationType = null, logonLuid = null;
                IntPtr ctok;
                if (N.OpenProcessToken(pi.hProcess, N.TOKEN_QUERY, out ctok))
                {
                    try { elevationType = ElevType(ctok); logonLuid = LogonLuid(ctok); }
                    finally { N.CloseHandle(ctok); }
                }
                uint csess; object sessionId = N.ProcessIdToSessionId((uint)pi.dwProcessId, out csess) ? (object)(long)csess : null;
                long parentPid = ParentOf((uint)pi.dwProcessId);

                // Now let it run; close the child-side handle copies so our read
                // gets EOF, and close our stdin write so the child sees EOF.
                N.ResumeThread(pi.hThread);
                N.CloseHandle(outWrite); outWrite = IntPtr.Zero;
                N.CloseHandle(inRead); inRead = IntPtr.Zero;
                N.CloseHandle(inWrite); inWrite = IntPtr.Zero;

                var sb = new MemoryStream();
                var fs = new FileStream(new SafeFileHandle(outRead, true), FileAccess.Read);
                outRead = IntPtr.Zero;   // the FileStream owns it now
                var reader = new Thread(delegate ()
                {
                    try { byte[] b = new byte[4096]; int n; while ((n = fs.Read(b, 0, b.Length)) > 0) sb.Write(b, 0, n); }
                    catch { }
                });
                reader.IsBackground = true; reader.Start();

                uint w = N.WaitForSingleObject(pi.hProcess, (uint)PerCandidateKillMs);
                bool timedOut = (w != N.WAIT_OBJECT_0);
                if (timedOut)
                {
                    try { N.TerminateProcess(pi.hProcess, 1); } catch { }
                    // KILL_ON_JOB_CLOSE reaps the grandchild only if the assign
                    // took; otherwise walk the pid tree so whoami can't orphan.
                    if (!jobAssigned) { try { KillTree((uint)pi.dwProcessId); } catch { } }
                }
                reader.Join(2000);
                try { fs.Dispose(); } catch { }

                string text = Encoding.UTF8.GetString(sb.ToArray());
                long gotBytes = sb.Length;
                bool marker = text.IndexOf("PROBE-OK", StringComparison.Ordinal) >= 0;
                string whoamiLevel = ParseWhoamiLevel(text);

                // Error field: timeout wins; else b3's launched-but-no-marker is
                // annotated (F2) so a reader of `winner` alone is not misled into
                // reading b3's seclogon stdio gap as the route failing; else null.
                // Any job-assign warning (F4) is attached without masking the above.
                object errObj;
                if (timedOut) errObj = Err("timeout", 0, "timeout");
                else if (kind == 3 && !marker)
                    errObj = new J().Add("api", "CreateProcessWithTokenW").Add("code", (object)null)
                        .Add("message", "launched but no stdio marker — CreateProcessWithTokenW routes the child through the "
                            + "secondary-logon service, which does not inherit the pipe handles; the token route may still be "
                            + "viable (see integrity/sessionId/elevationType), stdio round-trip pending");
                else errObj = null;
                if (jobWarn != null)
                {
                    if (errObj is J) ((J)errObj).Add("jobWarning", jobWarn);
                    else errObj = new J().Add("api", "AssignProcessToJobObject").Add("code", (object)null).Add("message", jobWarn);
                }

                var row = new J();
                row.Add("name", name).Add("attempted", true).Add("ok", !timedOut && marker)
                   .Add("childPid", (long)pi.dwProcessId).Add("parentPid", parentPid < 0 ? (object)null : (object)parentPid)
                   .Add("sessionId", sessionId).Add("integrity", whoamiLevel).Add("elevationType", elevationType)
                   .Add("logonLuid", logonLuid).Add("stdio", Stdio(0, gotBytes, marker, whoamiLevel))
                   .Add("ms", sw.ElapsedMilliseconds)
                   .Add("error", errObj);
                return row;
            }
            finally
            {
                if (outWrite != IntPtr.Zero) N.CloseHandle(outWrite);
                if (inRead != IntPtr.Zero) N.CloseHandle(inRead);
                if (inWrite != IntPtr.Zero) N.CloseHandle(inWrite);
                if (outRead != IntPtr.Zero) N.CloseHandle(outRead);
                if (launched)
                {
                    if (pi.hThread != IntPtr.Zero) N.CloseHandle(pi.hThread);
                    if (pi.hProcess != IntPtr.Zero) N.CloseHandle(pi.hProcess);
                }
                if (job != IntPtr.Zero) N.CloseHandle(job);     // KILL_ON_JOB_CLOSE reaps any survivor
                if (env != IntPtr.Zero) Marshal.FreeHGlobal(env);
            }
        }

        // F4/L4: a job object whose KILL_ON_JOB_CLOSE limit is VERIFIED. If
        // SetInformationJobObject fails, the job has no kill-on-close limit, so
        // we close it and return Zero — the caller then records a jobWarning and
        // (probe) falls back to a pid-tree kill, or (--launch) refuses to resume.
        static IntPtr MakeKillOnCloseJob()
        {
            IntPtr job = N.CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) return IntPtr.Zero;
            var info = new N.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = N.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            int size = Marshal.SizeOf(typeof(N.JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr p = Marshal.AllocHGlobal(size);
            bool ok;
            try { Marshal.StructureToPtr(info, p, false); ok = N.SetInformationJobObject(job, N.JobObjectExtendedLimitInformation, p, size); }
            finally { Marshal.FreeHGlobal(p); }
            if (!ok) { N.CloseHandle(job); return IntPtr.Zero; }
            return job;
        }

        /* ------------------------------------------------- --launch (4.3) -- */

        // Hold ONE Medium child (claude) on the EXE'S OWN std handles. The exe is
        // a HIGH child of the bridge; node (launch.js) handed it three pipe
        // handles as stdin/stdout/stderr. CreateProcessWithTokenW with
        // STARTF_USESTDHANDLES copies those three handles to the Medium child
        // (DOCUMENTED winbase.h; MS16-032 confirms seclogon DuplicateHandles
        // exactly the three), so the bridge talks to claude directly — the exe
        // writes exactly ONE line (the RECEIPT) to stdout before resuming, then
        // is silent on stdio and only relays the exit code (lens 6/7).
        //
        // Fails CLOSED and prints a {launchError} line to STDERR (never stdout —
        // stdout is the child's channel) on any refusal; a non-Medium / Full /
        // wrong-session child is terminated and never resumed (the receipt gate,
        // also re-checked node-side, L5). The env comes only from what node set
        // on this exe (launch.js spawns it with the scrubbed env), and the exe
        // REFUSES if any CLAUDE* key or vendor API key survived (lens 8; the
        // vendor list grew in slice 9.0, when Codex became CARL's second helm).
        static int LaunchHeld(string[] args)
        {
            var sw = Stopwatch.StartNew();
            string childExe = null, cwd = null, envFile = null;
            var childArgs = new List<string>();
            int i = 1;
            for (; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--") { i++; break; }
                else if (a == "--child-exe" && i + 1 < args.Length) childExe = args[++i];
                else if (a == "--cwd" && i + 1 < args.Length) cwd = args[++i];
                else if ((a == "--envfile" || a == "--env-file") && i + 1 < args.Length) envFile = args[++i];
                else { LaunchError("args", 0, "unexpected argument before '--': " + a); return 3; }
            }
            for (; i < args.Length; i++) childArgs.Add(args[i]);
            if (string.IsNullOrEmpty(childExe)) { LaunchError("args", 0, "--child-exe is required"); return 3; }
            if (string.IsNullOrEmpty(cwd)) cwd = Environment.GetEnvironmentVariable("SystemRoot") ?? @"C:\Windows";

            IntPtr launchTok = IntPtr.Zero, job = IntPtr.Zero, env = IntPtr.Zero;
            var pi = new N.PROCESS_INFORMATION();
            bool launched = false;
            try
            {
                string api; int code;
                launchTok = AcquireB3(out api, out code);
                if (launchTok == IntPtr.Zero) { LaunchError(api ?? "token", code, "could not acquire the shell (b3) token"); return 4; }

                string envErr;
                env = BuildLaunchEnv(out envErr);
                if (env == IntPtr.Zero) { LaunchError("env", 0, envErr ?? "env block build failed"); return 5; }

                // L4: refuse to resume without a verified kill-on-close job, so
                // claude + its node MCP child can never be orphaned.
                job = MakeKillOnCloseJob();
                if (job == IntPtr.Zero) { LaunchError("MakeKillOnCloseJob", Marshal.GetLastWin32Error(), "no verified KILL_ON_JOB_CLOSE job; refusing to resume (L4)"); return 6; }

                var si = new N.STARTUPINFO();
                si.cb = Marshal.SizeOf(typeof(N.STARTUPINFO));
                si.dwFlags = (int)N.STARTF_USESTDHANDLES;
                si.hStdInput = N.GetStdHandle(N.STD_INPUT_HANDLE);
                si.hStdOutput = N.GetStdHandle(N.STD_OUTPUT_HANDLE);
                si.hStdError = N.GetStdHandle(N.STD_ERROR_HANDLE);

                // One MS C-runtime command line, quoted so CommandLineToArgvW
                // (and claude's own argv parse) recover each arg byte-exact (L3).
                var cmdSb = new StringBuilder();
                cmdSb.Append(ArgvQuote(childExe));
                foreach (string ca in childArgs) { cmdSb.Append(' '); cmdSb.Append(ArgvQuote(ca)); }
                var cmdLine = new StringBuilder(cmdSb.ToString());

                uint flags = N.CREATE_SUSPENDED | N.CREATE_UNICODE_ENVIRONMENT | N.CREATE_NO_WINDOW;
                if (!N.CreateProcessWithTokenW(launchTok, 0, childExe, cmdLine, flags, env, cwd, ref si, out pi))
                { LaunchError("CreateProcessWithTokenW", Marshal.GetLastWin32Error(), "could not create the Medium child"); return 7; }
                launched = true;

                if (!N.AssignProcessToJobObject(job, pi.hProcess))
                {
                    int ac = Marshal.GetLastWin32Error();
                    try { N.TerminateProcess(pi.hProcess, 1); } catch { }
                    LaunchError("AssignProcessToJobObject", ac, "child not placed in the kill-on-close job; terminated, refusing to resume (L4)");
                    return 8;
                }

                // The receipt gate, read while SUSPENDED (race-free). Integrity,
                // elevation and the TS session all come from the child's own
                // token; the host session from ours.
                string childIl = null, elevationType = null, logonLuid = null;
                IntPtr ctok;
                if (N.OpenProcessToken(pi.hProcess, N.TOKEN_QUERY, out ctok))
                {
                    try { childIl = TokenIl(ctok); elevationType = ElevType(ctok); logonLuid = LogonLuid(ctok); }
                    finally { N.CloseHandle(ctok); }
                }
                uint csess; object childSession = N.ProcessIdToSessionId((uint)pi.dwProcessId, out csess) ? (object)(long)csess : null;
                uint hsess; object hostSession = N.ProcessIdToSessionId((uint)N.GetCurrentProcessId(), out hsess) ? (object)(long)hsess : null;
                long parentPid = ParentOf((uint)pi.dwProcessId);

                bool medium = string.Equals(childIl, "Medium", StringComparison.OrdinalIgnoreCase);
                bool notFull = !string.Equals(elevationType, "full", StringComparison.OrdinalIgnoreCase);
                bool sameSession = childSession != null && hostSession != null && (long)childSession == (long)hostSession;
                if (!(medium && notFull && sameSession))
                {
                    try { N.TerminateProcess(pi.hProcess, 1); } catch { }
                    LaunchError("receipt-gate", 0, "child did not de-elevate (il=" + (childIl ?? "null")
                        + ", elevationType=" + (elevationType ?? "null") + ", session=" + (childSession ?? "null")
                        + " vs host " + (hostSession ?? "null") + "); terminated, never resumed");
                    return 9;
                }

                // ONE receipt line to stdout, flushed, BEFORE the child runs, so
                // it cannot interleave with the child's own stdout (lens 2).
                var receipt = new J();
                receipt.Add("route", "b3").Add("childPid", (long)pi.dwProcessId)
                       .Add("parentPid", parentPid < 0 ? (object)null : (object)parentPid)
                       .Add("sessionId", childSession).Add("hostSessionId", hostSession)
                       .Add("integrity", childIl).Add("elevationType", elevationType)
                       .Add("logonLuid", logonLuid).Add("exeSha256", ExeSha())
                       .Add("launchMs", sw.ElapsedMilliseconds)
                       .Add("at", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture));
                WriteReceiptLine(Json.Write(receipt));

                N.ResumeThread(pi.hThread);

                // The exe now does nothing but wait and relay the exit code. It
                // does NOT read or write the shared stdio again (lens 6/7).
                N.WaitForSingleObject(pi.hProcess, N.INFINITE);
                uint childCode;
                uint exit = N.GetExitCodeProcess(pi.hProcess, out childCode) ? childCode : 0;
                return unchecked((int)exit);
            }
            catch (Exception e)
            {
                if (launched) { try { N.TerminateProcess(pi.hProcess, 1); } catch { } }
                LaunchError("launch", Marshal.GetHRForException(e), e.Message);
                return 10;
            }
            finally
            {
                if (launched)
                {
                    if (pi.hThread != IntPtr.Zero) N.CloseHandle(pi.hThread);
                    if (pi.hProcess != IntPtr.Zero) N.CloseHandle(pi.hProcess);
                }
                if (job != IntPtr.Zero) N.CloseHandle(job);     // on our death too: KILL_ON_JOB_CLOSE reaps the child
                if (env != IntPtr.Zero) Marshal.FreeHGlobal(env);
                if (launchTok != IntPtr.Zero) N.CloseHandle(launchTok);
            }
        }

        // Write ONE line to the real stdout handle WITHOUT closing it (the child
        // shares this handle), then flush. Never uses `using`, which would close
        // stdout and cut the child's output.
        static void WriteReceiptLine(string json)
        {
            var enc = new UTF8Encoding(false);
            byte[] b = enc.GetBytes("RECEIPT " + json + "\n");
            var o = Console.OpenStandardOutput();
            o.Write(b, 0, b.Length);
            o.Flush();
        }

        static void LaunchError(string api, int code, string message)
        {
            var row = new J().Add("launchError", new J().Add("api", (object)api).Add("code", code == 0 ? (object)null : (object)(long)code).Add("message", message));
            Console.Error.WriteLine(Json.Write(row));
        }

        // Slice 9.0: every vendor API key no CARL helm may ever see (CARL rides
        // subscription logins only — Claude OAuth, ChatGPT, SuperGrok, Google
        // AI Pro). The same names as brain.js VENDOR_KEYS; node scrubs them
        // first, this exe refuses to launch if one still arrives.
        static readonly string[] VendorKeys = { "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY", "XAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY" };

        // CLAUDE* (the Claude CLI's own session vars) or a vendor API key.
        static bool IsForbiddenEnvKey(string upperKey)
        {
            if (upperKey.StartsWith("CLAUDE", StringComparison.Ordinal)) return true;
            return Array.IndexOf(VendorKeys, upperKey) >= 0;
        }

        // The env block for --launch: exactly what node set on this exe (lens 8
        // — never merged with a separate High env, because launch.js spawns the
        // exe WITH the scrubbed env). Belt-and-suspenders: REFUSE if any key is
        // CLAUDE* or a vendor API key (VendorKeys), and guarantee MOTHERSHIP_BRIDGE=1.
        static IntPtr BuildLaunchEnv(out string err)
        {
            err = null;
            var vars = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (DictionaryEntry e in Environment.GetEnvironmentVariables())
            {
                string k = e.Key as string;
                if (string.IsNullOrEmpty(k)) continue;
                string ku = k.ToUpperInvariant();
                if (IsForbiddenEnvKey(ku))
                { err = "forbidden env key reached the launcher: " + k + " (node did not scrub the exe's env)"; return IntPtr.Zero; }
                vars[k] = Convert.ToString(e.Value, CultureInfo.InvariantCulture) ?? "";
            }
            vars["MOTHERSHIP_BRIDGE"] = "1";
            var sb = new StringBuilder();
            foreach (var kv in vars) { sb.Append(kv.Key).Append('=').Append(kv.Value).Append('\0'); }
            sb.Append('\0');
            byte[] bytes = Encoding.Unicode.GetBytes(sb.ToString());
            IntPtr p = Marshal.AllocHGlobal(bytes.Length);
            Marshal.Copy(bytes, 0, p, bytes.Length);
            return p;
        }

        // The inverse of CommandLineToArgvW (the MS C-runtime rule): a run of N
        // backslashes before a quote becomes 2N+1 backslashes + the quote; a
        // trailing run before the closing quote becomes 2N; otherwise literal.
        // Empty or whitespace/quote-free args are returned bare (L3).
        static string ArgvQuote(string arg)
        {
            if (!string.IsNullOrEmpty(arg) && arg.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return arg;
            var sb = new StringBuilder();
            sb.Append('"');
            for (int i = 0; ; i++)
            {
                int backslashes = 0;
                while (i < arg.Length && arg[i] == '\\') { i++; backslashes++; }
                if (i == arg.Length) { sb.Append('\\', backslashes * 2); break; }
                else if (arg[i] == '"') { sb.Append('\\', backslashes * 2 + 1); sb.Append('"'); }
                else { sb.Append('\\', backslashes); sb.Append(arg[i]); }
            }
            sb.Append('"');
            return sb.ToString();
        }

        // A sorted, double-null-terminated UTF-16 env block: no CLAUDE*, no
        // vendor API key (VendorKeys), plus MOTHERSHIP_BRIDGE=1 (E14 / §2.2).
        static IntPtr BuildScrubbedEnv()
        {
            var vars = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (DictionaryEntry e in Environment.GetEnvironmentVariables())
            {
                string k = e.Key as string;
                if (string.IsNullOrEmpty(k)) continue;
                string ku = k.ToUpperInvariant();
                if (IsForbiddenEnvKey(ku)) continue;
                vars[k] = Convert.ToString(e.Value, CultureInfo.InvariantCulture) ?? "";
            }
            vars["MOTHERSHIP_BRIDGE"] = "1";
            var sb = new StringBuilder();
            foreach (var kv in vars) { sb.Append(kv.Key).Append('=').Append(kv.Value).Append('\0'); }
            sb.Append('\0');
            byte[] bytes = Encoding.Unicode.GetBytes(sb.ToString());
            IntPtr p = Marshal.AllocHGlobal(bytes.Length);
            Marshal.Copy(bytes, 0, p, bytes.Length);
            return p;
        }

        static long ParentOf(uint pid)
        {
            IntPtr snap = N.CreateToolhelp32Snapshot(N.TH32CS_SNAPPROCESS, 0);
            if (snap == N.INVALID_HANDLE_VALUE || snap == IntPtr.Zero) return -1;
            try
            {
                var pe = new N.PROCESSENTRY32();
                pe.dwSize = (uint)Marshal.SizeOf(typeof(N.PROCESSENTRY32));
                if (N.Process32First(snap, ref pe))
                    do { if (pe.th32ProcessID == pid) return pe.th32ParentProcessID; } while (N.Process32Next(snap, ref pe));
                return -1;
            }
            finally { N.CloseHandle(snap); }
        }

        // Best-effort kill of a pid and every descendant. Used ONLY as the F4
        // fallback when the kill-on-close job could not be assigned, so a hung
        // child's whoami grandchild cannot be orphaned. Children first, then the
        // parent; the tree is shallow (cmd → whoami) and acyclic at an instant.
        static void KillTree(uint pid)
        {
            IntPtr snap = N.CreateToolhelp32Snapshot(N.TH32CS_SNAPPROCESS, 0);
            if (snap != N.INVALID_HANDLE_VALUE && snap != IntPtr.Zero)
            {
                try
                {
                    var pe = new N.PROCESSENTRY32();
                    pe.dwSize = (uint)Marshal.SizeOf(typeof(N.PROCESSENTRY32));
                    if (N.Process32First(snap, ref pe))
                        do { if (pe.th32ParentProcessID == pid && pe.th32ProcessID != pid) KillTree(pe.th32ProcessID); }
                        while (N.Process32Next(snap, ref pe));
                }
                finally { N.CloseHandle(snap); }
            }
            KillOne(pid);
        }

        static void KillOne(uint pid)
        {
            const uint PROCESS_TERMINATE = 0x0001;
            IntPtr h = N.OpenProcess(PROCESS_TERMINATE, false, pid);
            if (h != IntPtr.Zero) { try { N.TerminateProcess(h, 1); } catch { } finally { N.CloseHandle(h); } }
        }

        /* ------------------------------------------------ token readers -- */

        static string TokenIl(IntPtr tok)
        {
            IntPtr buf = Marshal.AllocHGlobal(256);
            try
            {
                int ret;
                if (!N.GetTokenInformation(tok, N.TokenIntegrityLevel, buf, 256, out ret)) return null;
                IntPtr sid = Marshal.ReadIntPtr(buf);   // TOKEN_MANDATORY_LABEL.Label.Sid
                int count = Marshal.ReadByte(N.GetSidSubAuthorityCount(sid));
                if (count < 1) return null;
                uint rid = (uint)Marshal.ReadInt32(N.GetSidSubAuthority(sid, (uint)(count - 1)));
                return RidToName(rid);
            }
            finally { Marshal.FreeHGlobal(buf); }
        }

        static string RidToName(uint rid)
        {
            return rid < 0x1000 ? "Untrusted" : rid < 0x2000 ? "Low" : rid < 0x2100 ? "Medium"
                : rid < 0x3000 ? "MediumPlus" : rid < 0x4000 ? "High" : rid < 0x5000 ? "System" : "Protected";
        }

        static string ElevType(IntPtr tok)
        {
            IntPtr buf = Marshal.AllocHGlobal(4);
            try
            {
                int ret;
                if (!N.GetTokenInformation(tok, N.TokenElevationType, buf, 4, out ret)) return null;
                int t = Marshal.ReadInt32(buf);
                return t == 2 ? "full" : t == 3 ? "limited" : t == 1 ? "default" : ("unknown(" + t + ")");
            }
            finally { Marshal.FreeHGlobal(buf); }
        }

        // TOKEN_STATISTICS.AuthenticationId (the logon LUID) at offset 8; informational.
        static string LogonLuid(IntPtr tok)
        {
            int len = 0; N.GetTokenInformation(tok, N.TokenStatistics, IntPtr.Zero, 0, out len);
            if (len < 16) len = 64;
            IntPtr buf = Marshal.AllocHGlobal(len);
            try
            {
                int ret;
                if (!N.GetTokenInformation(tok, N.TokenStatistics, buf, len, out ret)) return null;
                int low = Marshal.ReadInt32(buf, 8);
                int high = Marshal.ReadInt32(buf, 12);
                long v = ((long)high << 32) | (uint)low;
                return "0x" + v.ToString("X", CultureInfo.InvariantCulture);
            }
            finally { Marshal.FreeHGlobal(buf); }
        }

        static bool PrivHeld(IntPtr tok, string name)
        {
            N.LUID want;
            if (!N.LookupPrivilegeValue(null, name, out want)) return false;
            int len = 0; N.GetTokenInformation(tok, N.TokenPrivileges, IntPtr.Zero, 0, out len);
            if (len <= 0) return false;
            IntPtr buf = Marshal.AllocHGlobal(len);
            try
            {
                int ret;
                if (!N.GetTokenInformation(tok, N.TokenPrivileges, buf, len, out ret)) return false;
                int count = Marshal.ReadInt32(buf, 0);
                for (int i = 0; i < count; i++)
                {
                    int off = 4 + i * 12;                       // DWORD count, then LUID_AND_ATTRIBUTES[12] each
                    uint low = (uint)Marshal.ReadInt32(buf, off);
                    int high = Marshal.ReadInt32(buf, off + 4);
                    if (low == want.LowPart && high == want.HighPart) return true;
                }
                return false;
            }
            finally { Marshal.FreeHGlobal(buf); }
        }

        // The child's own integrity, read from its whoami /groups CSV (D1): the
        // mandatory-label SID S-1-16-<rid>.
        static string ParseWhoamiLevel(string text)
        {
            if (string.IsNullOrEmpty(text)) return null;
            int idx = text.IndexOf("S-1-16-", StringComparison.OrdinalIgnoreCase);
            if (idx < 0) return null;
            int i = idx + "S-1-16-".Length; int start = i;
            while (i < text.Length && text[i] >= '0' && text[i] <= '9') i++;
            if (i == start) return null;
            uint rid;
            if (!uint.TryParse(text.Substring(start, i - start), NumberStyles.Integer, CultureInfo.InvariantCulture, out rid)) return null;
            return RidToName(rid);
        }

        static J Err(string api, int code) { return Err(api, code, null); }
        static J Err(string api, int code, string overrideMsg)
        {
            string msg = overrideMsg;
            if (msg == null && code != 0)
            {
                try { msg = new Win32Exception(code).Message; } catch { msg = "error " + code; }
                string sym = SymName(code);
                if (sym != null) msg = sym + " (" + code + "): " + msg;
            }
            object codeVal = (code == 0 && overrideMsg == null) ? (object)null : (object)(long)code;
            if (overrideMsg == "timeout") codeVal = null;
            return new J().Add("api", (object)api).Add("code", codeVal).Add("message", msg ?? overrideMsg);
        }

        static string SymName(int code)
        {
            switch (code)
            {
                case 5: return "ERROR_ACCESS_DENIED";
                case 6: return "ERROR_INVALID_HANDLE";
                case 87: return "ERROR_INVALID_PARAMETER";
                case 1314: return "ERROR_PRIVILEGE_NOT_HELD";
                case 1346: return "ERROR_BAD_IMPERSONATION_LEVEL";
                case 1308: return "ERROR_NO_SUCH_LOGON_SESSION";
                case 1326: return "ERROR_LOGON_FAILURE";
                case 1312: return "ERROR_NO_SUCH_LOGON_SESSION";
                case 1297: return "ERROR_TOO_MANY_SECRETS";
                case 1385: return "ERROR_LOGON_TYPE_NOT_GRANTED";
                case 2: return "ERROR_FILE_NOT_FOUND";
                case 3: return "ERROR_PATH_NOT_FOUND";
                default: return null;
            }
        }

        static string ExeSha()
        {
            try
            {
                string path = Process.GetCurrentProcess().MainModule.FileName;
                using (var fs = File.OpenRead(path))
                using (var sha = SHA256.Create())
                {
                    byte[] h = sha.ComputeHash(fs);
                    var sb = new StringBuilder();
                    foreach (byte b in h) sb.Append(b.ToString("x2"));
                    return sb.ToString();
                }
            }
            catch { return null; }
        }
    }
}
