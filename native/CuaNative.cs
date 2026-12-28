using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace DshWindowsCua
{
    public static class CuaNative
    {
        // "DSHCUA" in hex: 0x445348435541 (x64) / 0x44534843 (x86 fallback)
        private static readonly IntPtr SYNTHETIC_MARKER = (IntPtr.Size == 8)
            ? new IntPtr(0x445348435541L)
            : new IntPtr(0x44534843);

        private const int WH_KEYBOARD_LL = 13;
        private const int WH_MOUSE_LL = 14;
        private const int WM_KEYDOWN = 0x0100;
        private const int WM_SYSKEYDOWN = 0x0104;
        private const int VK_ESCAPE = 0x1B;

        private const uint LLKHF_INJECTED = 0x00000010;
        private const uint LLKHF_LOWER_IL_INJECTED = 0x00000002;
        private const uint LLMHF_INJECTED = 0x00000001;

        private const uint INPUT_MOUSE = 0;
        private const uint INPUT_KEYBOARD = 1;

        private const uint MOUSEEVENTF_MOVE = 0x0001;
        private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        private const uint MOUSEEVENTF_LEFTUP = 0x0004;
        private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        private const uint MOUSEEVENTF_WHEEL = 0x0800;
        private const uint MOUSEEVENTF_HWHEEL = 0x1000;
        private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
        private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

        private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        private const uint KEYEVENTF_KEYUP = 0x0002;
        private const uint KEYEVENTF_UNICODE = 0x0004;

        private const int SM_XVIRTUALSCREEN = 76;
        private const int SM_YVIRTUALSCREEN = 77;
        private const int SM_CXVIRTUALSCREEN = 78;
        private const int SM_CYVIRTUALSCREEN = 79;

        private const int SW_RESTORE = 9;
        private const int SW_SHOW = 5;

        private static readonly BlockingCollection<string> _outQueue = new BlockingCollection<string>();
        private static readonly BlockingCollection<WorkItem> _workQueue = new BlockingCollection<WorkItem>();
        private static readonly ConcurrentDictionary<string, bool> _cancelledIds = new ConcurrentDictionary<string, bool>();

        private static int _yieldQuietMs = 2500;
        private static int _doubleEscWindowMs = 800;
        private static int _textEventIntervalMs = 2;

        private static volatile bool _hooksInstalled = false;
        private static volatile bool _emergencyStopped = false;
        private static long _lastUserInputMs = 0;
        private static long _lastUserInputEventEmitMs = 0;
        private static long _lastRealEscMs = 0;

        private static IntPtr _kbHook = IntPtr.Zero;
        private static IntPtr _mouseHook = IntPtr.Zero;
        private static LowLevelHookProc _kbProc;
        private static LowLevelHookProc _mouseProc;
        private static uint _hookThreadId = 0;

        private static readonly ManualResetEventSlim _hooksReadyEvent = new ManualResetEventSlim(false);
        private static volatile bool _shuttingDown = false;

        private delegate IntPtr LowLevelHookProc(int nCode, IntPtr wParam, IntPtr lParam);
        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        private sealed class WorkItem
        {
            public string Id;
            public string Method;
            public Dictionary<string, object> Params;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT
        {
            public int x;
            public int y;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MSG
        {
            public IntPtr hwnd;
            public uint message;
            public IntPtr wParam;
            public IntPtr lParam;
            public uint time;
            public POINT pt;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KBDLLHOOKSTRUCT
        {
            public uint vkCode;
            public uint scanCode;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MSLLHOOKSTRUCT
        {
            public POINT pt;
            public uint mouseData;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT
        {
            public uint type;
            public InputUnion U;
        }

        [StructLayout(LayoutKind.Explicit)]
        private struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
            [FieldOffset(0)] public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct HARDWAREINPUT
        {
            public uint uMsg;
            public ushort wParamL;
            public ushort wParamH;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct SHELLEXECUTEINFO
        {
            public int cbSize;
            public uint fMask;
            public IntPtr hwnd;
            public string lpVerb;
            public string lpFile;
            public string lpParameters;
            public string lpDirectory;
            public int nShow;
            public IntPtr hInstApp;
            public IntPtr lpIDList;
            public string lpClass;
            public IntPtr hkeyClass;
            public uint dwHotKey;
            public IntPtr hIcon;
            public IntPtr hProcess;
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelHookProc lpfn, IntPtr hMod, uint dwThreadId);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool UnhookWindowsHookEx(IntPtr hhk);

        [DllImport("user32.dll")]
        private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

        [DllImport("user32.dll")]
        private static extern bool PostThreadMessage(uint idThread, uint Msg, IntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr GetModuleHandle(string lpModuleName);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

        [DllImport("shcore.dll")]
        private static extern int SetProcessDpiAwareness(int awareness);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowTextLength(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool ShellExecuteEx(ref SHELLEXECUTEINFO lpExecInfo);

        private static JavaScriptSerializer CreateSerializer()
        {
            JavaScriptSerializer ser = new JavaScriptSerializer();
            ser.MaxJsonLength = int.MaxValue;
            return ser;
        }

        private static long NowUnixMs()
        {
            return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
        }

        private static void InitializeDpiAwareness()
        {
            try
            {
                // PER_MONITOR_AWARE_V2 = -4
                if (SetProcessDpiAwarenessContext(new IntPtr(-4)))
                {
                    return;
                }
            }
            catch
            {
                // Fallback below
            }

            try
            {
                // PROCESS_PER_MONITOR_DPI_AWARE = 2
                if (SetProcessDpiAwareness(2) == 0)
                {
                    return;
                }
            }
            catch
            {
                // Fallback below
            }

            try
            {
                SetProcessDPIAware();
            }
            catch
            {
                // Ignore if unavailable
            }
        }

        private static void EnqueueJson(object payload)
        {
            if (_shuttingDown) return;
            try
            {
                string json = CreateSerializer().Serialize(payload);
                _outQueue.Add(json);
            }
            catch
            {
                // Writer may already be closed
            }
        }

        private static void EmitEvent(string eventName, Dictionary<string, object> extra)
        {
            Dictionary<string, object> evt = new Dictionary<string, object>();
            evt["type"] = "event";
            evt["event"] = eventName;
            evt["timestampMs"] = NowUnixMs();
            if (extra != null)
            {
                foreach (KeyValuePair<string, object> kv in extra)
                {
                    evt[kv.Key] = kv.Value;
                }
            }
            EnqueueJson(evt);
        }

        private static void EmitResult(string id, Dictionary<string, object> result)
        {
            Dictionary<string, object> resp = new Dictionary<string, object>();
            resp["id"] = id;
            resp["result"] = result;
            EnqueueJson(resp);
        }

        private static void EmitError(string id, string code, string message, int retryAfterMs)
        {
            Dictionary<string, object> err = new Dictionary<string, object>();
            err["code"] = code;
            err["message"] = message;
            if (retryAfterMs > 0)
            {
                err["retryAfterMs"] = retryAfterMs;
            }
            Dictionary<string, object> resp = new Dictionary<string, object>();
            resp["id"] = id;
            resp["error"] = err;
            EnqueueJson(resp);
        }

        public static void Run(int yieldQuietMs, int doubleEscWindowMs, int textEventIntervalMs)
        {
            _yieldQuietMs = yieldQuietMs > 0 ? yieldQuietMs : 2500;
            _doubleEscWindowMs = doubleEscWindowMs > 0 ? doubleEscWindowMs : 800;
            _textEventIntervalMs = textEventIntervalMs >= 0 ? textEventIntervalMs : 2;

            InitializeDpiAwareness();

            Thread writerThread = new Thread(WriterLoop);
            writerThread.IsBackground = true;
            writerThread.Name = "CuaWriter";
            writerThread.Start();

            Thread hookThread = new Thread(HookLoop);
            hookThread.IsBackground = true;
            hookThread.Name = "CuaHooks";
            hookThread.Start();

            _hooksReadyEvent.Wait(5000);

            Thread workerThread = new Thread(WorkerLoop);
            workerThread.IsBackground = true;
            workerThread.Name = "CuaWorker";
            workerThread.Start();

            Dictionary<string, object> readyExtra = new Dictionary<string, object>();
            readyExtra["hooksInstalled"] = _hooksInstalled;
            readyExtra["virtualScreen"] = GetVirtualScreenDict();
            EmitEvent("ready", readyExtra);

            JavaScriptSerializer readerSer = CreateSerializer();
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                line = line.Trim();
                if (line.Length == 0) continue;

                try
                {
                    Dictionary<string, object> obj = readerSer.Deserialize<Dictionary<string, object>>(line);
                    if (obj == null)
                    {
                        Dictionary<string, object> pe = new Dictionary<string, object>();
                        pe["message"] = "Empty JSON object on stdin";
                        EmitEvent("protocol-error", pe);
                        continue;
                    }

                    object typeObj;
                    if (obj.TryGetValue("type", out typeObj) && string.Equals(Convert.ToString(typeObj), "cancel", StringComparison.Ordinal))
                    {
                        object cancelIdObj;
                        if (obj.TryGetValue("id", out cancelIdObj) && cancelIdObj != null)
                        {
                            _cancelledIds[Convert.ToString(cancelIdObj)] = true;
                        }
                        continue;
                    }

                    string id = obj.ContainsKey("id") ? Convert.ToString(obj["id"]) : null;
                    string method = obj.ContainsKey("method") ? Convert.ToString(obj["method"]) : null;
                    Dictionary<string, object> p = new Dictionary<string, object>();
                    if (obj.ContainsKey("params") && obj["params"] is Dictionary<string, object>)
                    {
                        p = (Dictionary<string, object>)obj["params"];
                    }

                    if (string.IsNullOrEmpty(id) || string.IsNullOrEmpty(method))
                    {
                        Dictionary<string, object> pe = new Dictionary<string, object>();
                        pe["message"] = "Missing id or method in request frame";
                        EmitEvent("protocol-error", pe);
                        continue;
                    }

                    WorkItem item = new WorkItem();
                    item.Id = id;
                    item.Method = method;
                    item.Params = p;
                    _workQueue.Add(item);
                }
                catch (Exception ex)
                {
                    Dictionary<string, object> pe = new Dictionary<string, object>();
                    pe["message"] = "Failed to parse stdin frame: " + ex.Message;
                    EmitEvent("protocol-error", pe);
                }
            }

            _shuttingDown = true;
            _workQueue.CompleteAdding();
            if (_hookThreadId != 0)
            {
                PostThreadMessage(_hookThreadId, 0x0012, IntPtr.Zero, IntPtr.Zero); // WM_QUIT
            }
            _outQueue.CompleteAdding();
        }

        private static void WriterLoop()
        {
            foreach (string frame in _outQueue.GetConsumingEnumerable())
            {
                try
                {
                    Console.Out.WriteLine(frame);
                    Console.Out.Flush();
                }
                catch
                {
                    break;
                }
            }
        }

        private static void HookLoop()
        {
            _hookThreadId = GetCurrentThreadId();
            _kbProc = new LowLevelHookProc(KeyboardHookCallback);
            _mouseProc = new LowLevelHookProc(MouseHookCallback);

            IntPtr hMod = IntPtr.Zero;
            try
            {
                using (Process curProcess = Process.GetCurrentProcess())
                using (ProcessModule curModule = curProcess.MainModule)
                {
                    if (curModule != null)
                    {
                        hMod = GetModuleHandle(curModule.ModuleName);
                    }
                }
            }
            catch
            {
                hMod = IntPtr.Zero;
            }

            _kbHook = SetWindowsHookEx(WH_KEYBOARD_LL, _kbProc, hMod, 0);
            _mouseHook = SetWindowsHookEx(WH_MOUSE_LL, _mouseProc, hMod, 0);
            _hooksInstalled = (_kbHook != IntPtr.Zero) && (_mouseHook != IntPtr.Zero);
            _hooksReadyEvent.Set();

            if (!_hooksInstalled)
            {
                if (_kbHook != IntPtr.Zero) { UnhookWindowsHookEx(_kbHook); _kbHook = IntPtr.Zero; }
                if (_mouseHook != IntPtr.Zero) { UnhookWindowsHookEx(_mouseHook); _mouseHook = IntPtr.Zero; }
                return;
            }

            MSG msg;
            int ret;
            while ((ret = GetMessage(out msg, IntPtr.Zero, 0, 0)) > 0)
            {
                // Message pump keeps LL hooks responsive
            }

            if (_kbHook != IntPtr.Zero) { UnhookWindowsHookEx(_kbHook); _kbHook = IntPtr.Zero; }
            if (_mouseHook != IntPtr.Zero) { UnhookWindowsHookEx(_mouseHook); _mouseHook = IntPtr.Zero; }
        }

        private static IntPtr KeyboardHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                KBDLLHOOKSTRUCT info = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
                bool injected = ((info.flags & (LLKHF_INJECTED | LLKHF_LOWER_IL_INJECTED)) != 0)
                    || (info.dwExtraInfo == SYNTHETIC_MARKER);

                if (!injected)
                {
                    long now = NowUnixMs();
                    RecordRealUserInput(now, "keyboard");

                    int msgId = wParam.ToInt32();
                    if ((msgId == WM_KEYDOWN || msgId == WM_SYSKEYDOWN) && info.vkCode == VK_ESCAPE)
                    {
                        long prev = Interlocked.Exchange(ref _lastRealEscMs, now);
                        if (prev > 0 && (now - prev) <= _doubleEscWindowMs)
                        {
                            LatchEmergencyStop("double-esc");
                        }
                    }
                }
            }
            return CallNextHookEx(_kbHook, nCode, wParam, lParam);
        }

        private static IntPtr MouseHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                MSLLHOOKSTRUCT info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
                bool injected = ((info.flags & LLMHF_INJECTED) != 0)
                    || (info.dwExtraInfo == SYNTHETIC_MARKER);

                if (!injected)
                {
                    RecordRealUserInput(NowUnixMs(), "mouse");
                }
            }
            return CallNextHookEx(_mouseHook, nCode, wParam, lParam);
        }

        private static void RecordRealUserInput(long nowMs, string source)
        {
            Interlocked.Exchange(ref _lastUserInputMs, nowMs);
            long lastEmit = Interlocked.Read(ref _lastUserInputEventEmitMs);
            if (nowMs - lastEmit >= 500)
            {
                if (Interlocked.CompareExchange(ref _lastUserInputEventEmitMs, nowMs, lastEmit) == lastEmit)
                {
                    Dictionary<string, object> extra = new Dictionary<string, object>();
                    extra["source"] = source;
                    EmitEvent("user-input", extra);
                }
            }
        }

        private static void LatchEmergencyStop(string source)
        {
            _emergencyStopped = true;
            Dictionary<string, object> extra = new Dictionary<string, object>();
            extra["source"] = source;
            extra["message"] = "Emergency stop latched by " + source;
            EmitEvent("emergency-stop", extra);
        }

        private static bool IsDesktopLocked()
        {
            IntPtr fg = GetForegroundWindow();
            if (fg == IntPtr.Zero)
            {
                return true;
            }
            try
            {
                uint pid = 0;
                GetWindowThreadProcessId(fg, out pid);
                if (pid == 0) return true;
                using (Process p = Process.GetProcessById((int)pid))
                {
                    if (string.Equals(p.ProcessName, "LockApp", StringComparison.OrdinalIgnoreCase))
                    {
                        return true;
                    }
                }
            }
            catch
            {
                // Unable to inspect foreground process
            }
            return false;
        }

        private static bool CheckGate(out string code, out string message, out int retryAfterMs)
        {
            code = null;
            message = null;
            retryAfterMs = 0;

            if (_emergencyStopped)
            {
                code = "EMERGENCY_STOP";
                message = "Emergency stop is latched (double-Esc). Call resume to continue.";
                return false;
            }

            if (!_hooksInstalled)
            {
                code = "SAFETY_UNAVAILABLE";
                message = "Low-level keyboard/mouse hooks are not installed; input blocked (fail-closed).";
                return false;
            }

            if (IsDesktopLocked())
            {
                code = "DESKTOP_LOCKED";
                message = "Windows desktop is locked (foreground is LockApp or NULL).";
                return false;
            }

            long lastUser = Interlocked.Read(ref _lastUserInputMs);
            if (lastUser > 0)
            {
                long elapsed = NowUnixMs() - lastUser;
                long remaining = _yieldQuietMs - elapsed;
                if (remaining > 0)
                {
                    code = "USER_ACTIVE";
                    retryAfterMs = (int)remaining;
                    message = "User input detected recently; yielding for " + retryAfterMs + "ms.";
                    return false;
                }
            }

            return true;
        }

        private static bool IsCancelled(string id)
        {
            bool flag;
            return _cancelledIds.TryGetValue(id, out flag) && flag;
        }

        private static void WorkerLoop()
        {
            foreach (WorkItem item in _workQueue.GetConsumingEnumerable())
            {
                try
                {
                    if (IsCancelled(item.Id))
                    {
                        EmitError(item.Id, "CANCELLED", "Request cancelled before execution.", 0);
                        continue;
                    }

                    HandleRequest(item);
                }
                catch (Exception ex)
                {
                    EmitError(item.Id, "NATIVE_EXCEPTION", ex.Message, 0);
                }
                finally
                {
                    bool removed;
                    _cancelledIds.TryRemove(item.Id, out removed);
                }
            }
        }

        private static void HandleRequest(WorkItem item)
        {
            string m = item.Method;

            if (m == "status")
            {
                EmitResult(item.Id, BuildStatusResult());
                return;
            }
            if (m == "resume")
            {
                _emergencyStopped = false;
                EmitEvent("resumed", null);
                EmitResult(item.Id, BuildStatusResult());
                return;
            }
            if (m == "simulateSafetyEvent")
            {
                string evt = GetString(item.Params, "event", "");
                if (evt == "double-esc")
                {
                    LatchEmergencyStop("simulated-double-esc");
                    EmitResult(item.Id, BuildStatusResult());
                    return;
                }
                if (evt == "user-input")
                {
                    long now = NowUnixMs();
                    Interlocked.Exchange(ref _lastUserInputMs, now);
                    Dictionary<string, object> extra = new Dictionary<string, object>();
                    extra["source"] = "simulated-user-input";
                    EmitEvent("user-input", extra);
                    EmitResult(item.Id, BuildStatusResult());
                    return;
                }
                EmitError(item.Id, "INVALID_PARAMS", "Unsupported simulateSafetyEvent value: " + evt, 0);
                return;
            }
            if (m == "listWindows")
            {
                EmitResult(item.Id, DoListWindows());
                return;
            }
            if (m == "screenshot")
            {
                int monitor = GetInt(item.Params, "monitor", -1);
                EmitResult(item.Id, DoScreenshot(monitor));
                return;
            }

            // Input-class methods must pass CheckGate()
            string gateCode, gateMsg;
            int retryMs;
            if (!CheckGate(out gateCode, out gateMsg, out retryMs))
            {
                EmitError(item.Id, gateCode, gateMsg, retryMs);
                return;
            }

            if (m == "mouseMove")
            {
                int x = GetInt(item.Params, "x", 0);
                int y = GetInt(item.Params, "y", 0);
                MoveMouseAbsolute(x, y);
                Dictionary<string, object> res = new Dictionary<string, object>();
                res["x"] = x;
                res["y"] = y;
                EmitResult(item.Id, res);
                return;
            }

            if (m == "click")
            {
                DoClick(item);
                return;
            }

            if (m == "scroll")
            {
                DoScroll(item);
                return;
            }

            if (m == "drag")
            {
                DoDrag(item);
                return;
            }

            if (m == "typeText")
            {
                DoTypeText(item);
                return;
            }

            if (m == "pressKey")
            {
                DoPressKey(item);
                return;
            }

            if (m == "focusWindow")
            {
                DoFocusWindow(item);
                return;
            }

            if (m == "open")
            {
                DoOpen(item);
                return;
            }

            EmitError(item.Id, "UNKNOWN_METHOD", "Unknown method: " + m, 0);
        }

        private static Dictionary<string, object> GetVirtualScreenDict()
        {
            Dictionary<string, object> vs = new Dictionary<string, object>();
            vs["x"] = GetSystemMetrics(SM_XVIRTUALSCREEN);
            vs["y"] = GetSystemMetrics(SM_YVIRTUALSCREEN);
            vs["width"] = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            vs["height"] = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            return vs;
        }

        private static Dictionary<string, object> BuildStatusResult()
        {
            long lastUser = Interlocked.Read(ref _lastUserInputMs);
            int retryAfterMs = 0;
            if (lastUser > 0)
            {
                long rem = _yieldQuietMs - (NowUnixMs() - lastUser);
                if (rem > 0) retryAfterMs = (int)rem;
            }

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["emergencyStopped"] = _emergencyStopped;
            res["hooksInstalled"] = _hooksInstalled;
            res["sessionLocked"] = IsDesktopLocked();
            res["userActive"] = retryAfterMs > 0;
            res["retryAfterMs"] = retryAfterMs;
            res["virtualScreen"] = GetVirtualScreenDict();
            return res;
        }

        private static Dictionary<string, object> DoScreenshot(int monitorIndex)
        {
            Rectangle bounds;
            if (monitorIndex >= 0)
            {
                Screen[] screens = Screen.AllScreens;
                if (monitorIndex >= screens.Length)
                {
                    throw new ArgumentOutOfRangeException("monitor", "Monitor index out of range.");
                }
                bounds = screens[monitorIndex].Bounds;
            }
            else
            {
                bounds = new Rectangle(
                    GetSystemMetrics(SM_XVIRTUALSCREEN),
                    GetSystemMetrics(SM_YVIRTUALSCREEN),
                    GetSystemMetrics(SM_CXVIRTUALSCREEN),
                    GetSystemMetrics(SM_CYVIRTUALSCREEN)
                );
            }

            if (bounds.Width <= 0 || bounds.Height <= 0)
            {
                throw new InvalidOperationException("Virtual screen dimensions are invalid.");
            }

            using (Bitmap bmp = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppArgb))
            {
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    g.CopyFromScreen(bounds.X, bounds.Y, 0, 0, bounds.Size, CopyPixelOperation.SourceCopy);
                }

                using (MemoryStream ms = new MemoryStream())
                {
                    bmp.Save(ms, ImageFormat.Png);
                    string b64 = Convert.ToBase64String(ms.ToArray());
                    Dictionary<string, object> res = new Dictionary<string, object>();
                    res["base64"] = b64;
                    res["width"] = bounds.Width;
                    res["height"] = bounds.Height;
                    res["x"] = bounds.X;
                    res["y"] = bounds.Y;
                    if (monitorIndex >= 0) res["monitor"] = monitorIndex;
                    return res;
                }
            }
        }

        private static Dictionary<string, object> DoListWindows()
        {
            List<Dictionary<string, object>> list = new List<Dictionary<string, object>>();
            IntPtr fg = GetForegroundWindow();

            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                if (!IsWindowVisible(hWnd)) return true;
                int len = GetWindowTextLength(hWnd);
                if (len <= 0) return true;

                StringBuilder sb = new StringBuilder(len + 1);
                GetWindowText(hWnd, sb, sb.Capacity);
                string title = sb.ToString();
                if (string.IsNullOrWhiteSpace(title)) return true;

                RECT r;
                GetWindowRect(hWnd, out r);
                uint pid = 0;
                GetWindowThreadProcessId(hWnd, out pid);
                string procName = "";
                try
                {
                    using (Process p = Process.GetProcessById((int)pid))
                    {
                        procName = p.ProcessName;
                    }
                }
                catch
                {
                    // ignore inaccessible process
                }

                Dictionary<string, object> w = new Dictionary<string, object>();
                w["windowId"] = hWnd.ToInt64();
                w["title"] = title;
                w["processName"] = procName;
                w["pid"] = (int)pid;
                w["focused"] = (hWnd == fg);
                w["minimized"] = IsIconic(hWnd);
                w["x"] = r.Left;
                w["y"] = r.Top;
                w["width"] = r.Right - r.Left;
                w["height"] = r.Bottom - r.Top;
                list.Add(w);
                return true;
            }, IntPtr.Zero);

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["windows"] = list;
            return res;
        }

        private static void DoFocusWindow(WorkItem item)
        {
            long idVal = GetLong(item.Params, "windowId", 0);
            if (idVal == 0)
            {
                EmitError(item.Id, "INVALID_PARAMS", "Invalid windowId.", 0);
                return;
            }
            IntPtr hWnd = new IntPtr(idVal);
            if (IsIconic(hWnd))
            {
                ShowWindow(hWnd, SW_RESTORE);
            }
            IntPtr before = GetForegroundWindow();
            bool ok = SetForegroundWindow(hWnd);
            // Let the shell settle, then sample the ACTUAL foreground so `focused`
            // reflects reality (avoids a false negative that forces agent retries).
            System.Threading.Thread.Sleep(400);
            IntPtr after = GetForegroundWindow();
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["windowId"] = idVal;
            res["focused"] = (after == hWnd);
            res["foregroundChanged"] = (after != before);
            EmitResult(item.Id, res);
        }

        private static void DoOpen(WorkItem item)
        {
            string target = GetString(item.Params, "target", "");
            if (string.IsNullOrWhiteSpace(target))
            {
                EmitError(item.Id, "INVALID_PARAMS", "Missing target for open.", 0);
                return;
            }

            // ShellExecuteEx (fMask=0) avoids stdio pipe handle inheritance leaks
            SHELLEXECUTEINFO sei = new SHELLEXECUTEINFO();
            sei.cbSize = Marshal.SizeOf(typeof(SHELLEXECUTEINFO));
            sei.fMask = 0;
            sei.hwnd = IntPtr.Zero;
            sei.lpVerb = "open";
            sei.lpFile = target;
            sei.lpParameters = null;
            sei.lpDirectory = null;
            sei.nShow = SW_SHOW;

            bool ok = ShellExecuteEx(ref sei);
            if (!ok)
            {
                int errCode = Marshal.GetLastWin32Error();
                EmitError(item.Id, "OPEN_FAILED", "ShellExecuteEx failed with Win32 error " + errCode, 0);
                return;
            }

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["target"] = target;
            res["opened"] = true;
            EmitResult(item.Id, res);
        }

        private static void MoveMouseAbsolute(int x, int y)
        {
            int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            int vw = Math.Max(2, GetSystemMetrics(SM_CXVIRTUALSCREEN));
            int vh = Math.Max(2, GetSystemMetrics(SM_CYVIRTUALSCREEN));

            int nx = (int)Math.Round(((double)(x - vx) * 65535.0) / (double)(vw - 1));
            int ny = (int)Math.Round(((double)(y - vy) * 65535.0) / (double)(vh - 1));
            if (nx < 0) nx = 0;
            if (nx > 65535) nx = 65535;
            if (ny < 0) ny = 0;
            if (ny > 65535) ny = 65535;

            INPUT[] inputs = new INPUT[1];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].U.mi.dx = nx;
            inputs[0].U.mi.dy = ny;
            inputs[0].U.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
            inputs[0].U.mi.dwExtraInfo = SYNTHETIC_MARKER;
            SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void SendMouseButton(string button, bool down)
        {
            uint flag;
            if (button == "right")
            {
                flag = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
            }
            else if (button == "middle")
            {
                flag = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
            }
            else
            {
                flag = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
            }

            INPUT[] inputs = new INPUT[1];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].U.mi.dwFlags = flag;
            inputs[0].U.mi.dwExtraInfo = SYNTHETIC_MARKER;
            SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void DoClick(WorkItem item)
        {
            int x = GetInt(item.Params, "x", 0);
            int y = GetInt(item.Params, "y", 0);
            string button = GetString(item.Params, "button", "left");
            int clickCount = GetInt(item.Params, "clickCount", 1);
            int holdMs = GetInt(item.Params, "holdMs", 0);

            MoveMouseAbsolute(x, y);
            for (int i = 0; i < clickCount; i++)
            {
                string gCode, gMsg;
                int gRetry;
                if (!CheckGate(out gCode, out gMsg, out gRetry))
                {
                    EmitError(item.Id, gCode, gMsg, gRetry);
                    return;
                }
                if (IsCancelled(item.Id))
                {
                    EmitError(item.Id, "CANCELLED", "Click cancelled.", 0);
                    return;
                }
                SendMouseButton(button, true);
                try
                {
                    if (holdMs > 0) Thread.Sleep(holdMs);
                }
                finally
                {
                    SendMouseButton(button, false);
                }
                if (i + 1 < clickCount) Thread.Sleep(40);
            }

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["x"] = x;
            res["y"] = y;
            res["button"] = button;
            res["clickCount"] = clickCount;
            EmitResult(item.Id, res);
        }

        private static void DoScroll(WorkItem item)
        {
            if (item.Params.ContainsKey("x") && item.Params.ContainsKey("y"))
            {
                MoveMouseAbsolute(GetInt(item.Params, "x", 0), GetInt(item.Params, "y", 0));
            }
            int dy = GetInt(item.Params, "deltaLinesY", 0);
            int dx = GetInt(item.Params, "deltaLinesX", 0);

            if (dy != 0)
            {
                INPUT[] inputs = new INPUT[1];
                inputs[0].type = INPUT_MOUSE;
                inputs[0].U.mi.dwFlags = MOUSEEVENTF_WHEEL;
                inputs[0].U.mi.mouseData = unchecked((uint)(dy * 120));
                inputs[0].U.mi.dwExtraInfo = SYNTHETIC_MARKER;
                SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
            }
            if (dx != 0)
            {
                INPUT[] inputs = new INPUT[1];
                inputs[0].type = INPUT_MOUSE;
                inputs[0].U.mi.dwFlags = MOUSEEVENTF_HWHEEL;
                inputs[0].U.mi.mouseData = unchecked((uint)(dx * 120));
                inputs[0].U.mi.dwExtraInfo = SYNTHETIC_MARKER;
                SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
            }

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["deltaLinesX"] = dx;
            res["deltaLinesY"] = dy;
            EmitResult(item.Id, res);
        }

        private static void DoDrag(WorkItem item)
        {
            int fromX = GetInt(item.Params, "fromX", 0);
            int fromY = GetInt(item.Params, "fromY", 0);
            int toX = GetInt(item.Params, "toX", 0);
            int toY = GetInt(item.Params, "toY", 0);
            string button = GetString(item.Params, "button", "left");
            int durationMs = GetInt(item.Params, "durationMs", 250);
            int steps = GetInt(item.Params, "steps", 16);
            if (steps < 2) steps = 2;
            int stepDelay = Math.Max(1, durationMs / steps);

            MoveMouseAbsolute(fromX, fromY);
            SendMouseButton(button, true);
            bool aborted = false;
            string abortCode = null;
            string abortMsg = null;
            int abortRetry = 0;

            try
            {
                for (int i = 1; i <= steps; i++)
                {
                    if (IsCancelled(item.Id))
                    {
                        aborted = true;
                        abortCode = "CANCELLED";
                        abortMsg = "Drag cancelled mid-flight.";
                        break;
                    }
                    if (!CheckGate(out abortCode, out abortMsg, out abortRetry))
                    {
                        aborted = true;
                        break;
                    }
                    double t = (double)i / (double)steps;
                    int cx = (int)Math.Round(fromX + (toX - fromX) * t);
                    int cy = (int)Math.Round(fromY + (toY - fromY) * t);
                    MoveMouseAbsolute(cx, cy);
                    Thread.Sleep(stepDelay);
                }
            }
            finally
            {
                SendMouseButton(button, false);
            }

            if (aborted)
            {
                EmitError(item.Id, abortCode, abortMsg, abortRetry);
                return;
            }

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["fromX"] = fromX;
            res["fromY"] = fromY;
            res["toX"] = toX;
            res["toY"] = toY;
            EmitResult(item.Id, res);
        }

        private static void DoTypeText(WorkItem item)
        {
            string text = GetString(item.Params, "text", "");
            int sent = 0;

            for (int i = 0; i < text.Length; i++)
            {
                if ((i % 8) == 0)
                {
                    if (IsCancelled(item.Id))
                    {
                        EmitError(item.Id, "CANCELLED", "typeText cancelled after " + sent + " chars.", 0);
                        return;
                    }
                    string gCode, gMsg;
                    int gRetry;
                    if (!CheckGate(out gCode, out gMsg, out gRetry))
                    {
                        EmitError(item.Id, gCode, gMsg, gRetry);
                        return;
                    }
                }

                ushort unit = (ushort)text[i];
                INPUT[] pair = new INPUT[2];
                pair[0].type = INPUT_KEYBOARD;
                pair[0].U.ki.wVk = 0;
                pair[0].U.ki.wScan = unit;
                pair[0].U.ki.dwFlags = KEYEVENTF_UNICODE;
                pair[0].U.ki.dwExtraInfo = SYNTHETIC_MARKER;

                pair[1].type = INPUT_KEYBOARD;
                pair[1].U.ki.wVk = 0;
                pair[1].U.ki.wScan = unit;
                pair[1].U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
                pair[1].U.ki.dwExtraInfo = SYNTHETIC_MARKER;

                SendInput(2, pair, Marshal.SizeOf(typeof(INPUT)));
                sent++;
                if (_textEventIntervalMs > 0)
                {
                    Thread.Sleep(_textEventIntervalMs);
                }
            }

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["typedLength"] = sent;
            EmitResult(item.Id, res);
        }

        private static ushort ResolveVirtualKey(string keyName)
        {
            string k = keyName.Trim().ToLowerInvariant();
            if (k.Length == 1)
            {
                char c = char.ToUpperInvariant(k[0]);
                if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9'))
                {
                    return (ushort)c;
                }
            }
            switch (k)
            {
                case "enter":
                case "return": return 0x0D;
                case "tab": return 0x09;
                case "escape":
                case "esc": return 0x1B;
                case "backspace": return 0x08;
                case "space": return 0x20;
                case "delete":
                case "del": return 0x2E;
                case "insert": return 0x2D;
                case "home": return 0x24;
                case "end": return 0x23;
                case "pageup": return 0x21;
                case "pagedown": return 0x22;
                case "left": return 0x25;
                case "up": return 0x26;
                case "right": return 0x27;
                case "down": return 0x28;
                case "ctrl":
                case "control": return 0x11;
                case "alt": return 0x12;
                case "shift": return 0x10;
                case "win":
                case "meta": return 0x5B;
                case "f1": return 0x70;
                case "f2": return 0x71;
                case "f3": return 0x72;
                case "f4": return 0x73;
                case "f5": return 0x74;
                case "f6": return 0x75;
                case "f7": return 0x76;
                case "f8": return 0x77;
                case "f9": return 0x78;
                case "f10": return 0x79;
                case "f11": return 0x7A;
                case "f12": return 0x7B;
                default: return 0;
            }
        }

        private static void SendKeyVk(ushort vk, bool keyUp)
        {
            INPUT[] inputs = new INPUT[1];
            inputs[0].type = INPUT_KEYBOARD;
            inputs[0].U.ki.wVk = vk;
            inputs[0].U.ki.dwFlags = keyUp ? KEYEVENTF_KEYUP : 0;
            inputs[0].U.ki.dwExtraInfo = SYNTHETIC_MARKER;
            SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void DoPressKey(WorkItem item)
        {
            string key = GetString(item.Params, "key", "");
            ushort vk = ResolveVirtualKey(key);
            if (vk == 0)
            {
                EmitError(item.Id, "INVALID_KEY", "Unsupported key: " + key, 0);
                return;
            }

            List<ushort> modVks = new List<ushort>();
            object modsObj;
            if (item.Params.TryGetValue("modifiers", out modsObj) && modsObj is IEnumerable)
            {
                foreach (object mo in (IEnumerable)modsObj)
                {
                    ushort mvk = ResolveVirtualKey(Convert.ToString(mo));
                    if (mvk != 0) modVks.Add(mvk);
                }
            }

            for (int i = 0; i < modVks.Count; i++)
            {
                SendKeyVk(modVks[i], false);
            }
            try
            {
                SendKeyVk(vk, false);
                SendKeyVk(vk, true);
            }
            finally
            {
                for (int i = modVks.Count - 1; i >= 0; i--)
                {
                    SendKeyVk(modVks[i], true);
                }
            }

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["key"] = key;
            EmitResult(item.Id, res);
        }

        private static string GetString(Dictionary<string, object> dict, string key, string fallback)
        {
            object val;
            if (dict.TryGetValue(key, out val) && val != null)
            {
                return Convert.ToString(val);
            }
            return fallback;
        }

        private static int GetInt(Dictionary<string, object> dict, string key, int fallback)
        {
            object val;
            if (dict.TryGetValue(key, out val) && val != null)
            {
                return Convert.ToInt32(val);
            }
            return fallback;
        }

        private static long GetLong(Dictionary<string, object> dict, string key, long fallback)
        {
            object val;
            if (dict.TryGetValue(key, out val) && val != null)
            {
                return Convert.ToInt64(val);
            }
            return fallback;
        }
    }
}
