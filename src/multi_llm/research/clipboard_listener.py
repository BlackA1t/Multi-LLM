"""Windows metadata listener and bounded Unicode clipboard reader."""
import ctypes
from ctypes import wintypes as w
from dataclasses import dataclass
import os
from pathlib import PureWindowsPath
from threading import Event, Thread
import time

MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024
UPDATE, STOP, UNICODE_TEXT = 0x031D, 0x8001, 13


@dataclass(frozen=True)
class ClipboardIdentity:
    sequence: int
    foreground: int
    owner: int
    owner_pid: int


def _api(dll, name, result, *parameters):
    function = getattr(dll, name)
    function.restype, function.argtypes = result, parameters
    return function


def chrome_parent():
    """Resolve the actual ancestor of the native executable, never a PID supplied by IPC."""
    class ProcessEntry(ctypes.Structure):
        _fields_ = [
            ("size", w.DWORD), ("usage", w.DWORD), ("pid", w.DWORD), ("heap", ctypes.c_size_t),
            ("module", w.DWORD), ("threads", w.DWORD), ("parent", w.DWORD), ("priority", w.LONG),
            ("flags", w.DWORD), ("exe", w.WCHAR * 260),
        ]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    snapshot = _api(kernel, "CreateToolhelp32Snapshot", w.HANDLE, w.DWORD, w.DWORD)
    close = _api(kernel, "CloseHandle", w.BOOL, w.HANDLE)
    first = _api(kernel, "Process32FirstW", w.BOOL, w.HANDLE, ctypes.POINTER(ProcessEntry))
    next_entry = _api(kernel, "Process32NextW", w.BOOL, w.HANDLE, ctypes.POINTER(ProcessEntry))
    open_process = _api(kernel, "OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
    image = _api(kernel, "QueryFullProcessImageNameW", w.BOOL, w.HANDLE, w.DWORD, w.LPWSTR, ctypes.POINTER(w.DWORD))
    process_times = _api(kernel, "GetProcessTimes", w.BOOL, w.HANDLE, *([ctypes.POINTER(w.FILETIME)] * 4))
    session_id = _api(kernel, "ProcessIdToSessionId", w.BOOL, w.DWORD, ctypes.POINTER(w.DWORD))
    host_session = w.DWORD()
    if not session_id(os.getpid(), ctypes.byref(host_session)) or host_session.value == 0:
        return None
    handle = snapshot(2, 0)
    if not handle or handle == w.HANDLE(-1).value:
        return None
    entries = {}
    try:
        entry = ProcessEntry()
        entry.size = ctypes.sizeof(entry)
        okay = first(handle, ctypes.byref(entry))
        while okay:
            entries[entry.pid] = entry.parent
            okay = next_entry(handle, ctypes.byref(entry))
    finally:
        close(handle)

    current = os.getpid()
    child_creation = None
    approved_images = {
        PureWindowsPath(base) / "Google/Chrome/Application/chrome.exe"
        for variable in ("ProgramFiles", "ProgramW6432", "ProgramFiles(x86)", "LOCALAPPDATA")
        if (base := os.environ.get(variable))
    }
    for _ in range(6):
        parent_session = w.DWORD()
        if not session_id(current, ctypes.byref(parent_session)) or parent_session.value != host_session.value:
            return None
        process = open_process(0x1000, False, current)
        if not process:
            return None
        try:
            buffer = ctypes.create_unicode_buffer(32768)
            length = w.DWORD(len(buffer))
            times = [w.FILETIME() for _ in range(4)]
            if not image(process, 0, buffer, ctypes.byref(length)) or not process_times(
                    process, *(ctypes.byref(value) for value in times)):
                return None
            created = (times[0].dwHighDateTime << 32) | times[0].dwLowDateTime
            if child_creation is not None and created > child_creation:
                return None
            executable = PureWindowsPath(buffer.value)
            if executable in approved_images:
                return current
            if executable.name.lower() not in {"python.exe", "pythonw.exe", "multi-llm-native-host.exe", "cmd.exe"}:
                return None
            child_creation, current = created, entries.get(current, 0)
        finally:
            close(process)
    return None


class Win32Clipboard:
    def __init__(self, chrome_pid):
        self.chrome_pid = chrome_pid
        user = ctypes.WinDLL("user32", use_last_error=True)
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        open_process = _api(kernel, "OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
        self.chrome_handle = open_process(0x00100000, False, chrome_pid) if chrome_pid else None
        self.wait_process = _api(kernel, "WaitForSingleObject", w.DWORD, w.HANDLE, w.DWORD)
        self.close_handle = _api(kernel, "CloseHandle", w.BOOL, w.HANDLE)
        self.sequence = _api(user, "GetClipboardSequenceNumber", w.DWORD)
        self.foreground = _api(user, "GetForegroundWindow", w.HWND)
        self.owner = _api(user, "GetClipboardOwner", w.HWND)
        self.pid = _api(user, "GetWindowThreadProcessId", w.DWORD, w.HWND, ctypes.POINTER(w.DWORD))
        self.visible = _api(user, "IsWindowVisible", w.BOOL, w.HWND)
        self.window_class = _api(user, "GetClassNameW", ctypes.c_int, w.HWND, w.LPWSTR, ctypes.c_int)
        self.window_callback = ctypes.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
        self.enumerate = _api(user, "EnumWindows", w.BOOL, self.window_callback, w.LPARAM)
        self.open = _api(user, "OpenClipboard", w.BOOL, w.HWND)
        self.close = _api(user, "CloseClipboard", w.BOOL)
        self.data = _api(user, "GetClipboardData", w.HANDLE, w.UINT)
        self.has_format = _api(user, "IsClipboardFormatAvailable", w.BOOL, w.UINT)
        self.size = _api(kernel, "GlobalSize", ctypes.c_size_t, w.HANDLE)
        self.lock = _api(kernel, "GlobalLock", ctypes.c_void_p, w.HANDLE)
        self.unlock = _api(kernel, "GlobalUnlock", w.BOOL, w.HANDLE)
        self.instance = _api(kernel, "GetModuleHandleW", w.HINSTANCE, w.LPCWSTR)
        self.create = _api(user, "CreateWindowExW", w.HWND, w.DWORD, w.LPCWSTR, w.LPCWSTR, w.DWORD,
                           ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, w.HWND, w.HMENU, w.HINSTANCE, w.LPVOID)
        self.destroy = _api(user, "DestroyWindow", w.BOOL, w.HWND)
        self.add = _api(user, "AddClipboardFormatListener", w.BOOL, w.HWND)
        self.remove = _api(user, "RemoveClipboardFormatListener", w.BOOL, w.HWND)
        self.message = _api(user, "GetMessageW", ctypes.c_int, ctypes.POINTER(w.MSG), w.HWND, w.UINT, w.UINT)
        self.post = _api(user, "PostMessageW", w.BOOL, w.HWND, w.UINT, w.WPARAM, w.LPARAM)
        self.window = None
        self.registered = False
        self.ready = Event()
        self.stopping = Event()
        self.thread = None

    def window_pid(self, hwnd):
        value = w.DWORD()
        if hwnd:
            self.pid(hwnd, ctypes.byref(value))
        return value.value

    def context_window(self):
        if not self.chrome_handle or self.wait_process(self.chrome_handle, 0) != 0x102:
            return None
        foreground = self.foreground()
        if not foreground or self.window_pid(foreground) != self.chrome_pid:
            return None
        visible = []

        @self.window_callback
        def append_chrome(hwnd, _):
            if self.visible(hwnd) and self.window_pid(hwnd) == self.chrome_pid:
                name = ctypes.create_unicode_buffer(64)
                self.window_class(hwnd, name, len(name))
                if name.value == "Chrome_WidgetWin_1":
                    visible.append(hwnd)
            return True

        return foreground if self.enumerate(append_chrome, 0) and visible == [foreground] else None

    def identity(self):
        owner = self.owner()
        return ClipboardIdentity(self.sequence(), self.foreground() or 0, owner or 0, self.window_pid(owner))

    def read(self, expected, allowed):
        if not allowed() or self.identity() != expected or not self.open(None):
            return None
        try:
            if not allowed() or self.identity() != expected or not self.has_format(UNICODE_TEXT):
                return None
            handle = self.data(UNICODE_TEXT)
            if not handle or not allowed() or self.identity() != expected:
                return None
            size = self.size(handle)
            if not 2 <= size <= MAX_SNAPSHOT_BYTES or size % 2:
                return None
            address = self.lock(handle)
            if not address:
                return None
            try:
                data = ctypes.string_at(address, size)
                if not allowed() or self.identity() != expected:
                    return None
                text, separator, _ = data.decode("utf-16-le", errors="strict").partition("\0")
                return text if separator else None
            except UnicodeError:
                return None
            finally:
                self.unlock(handle)
        finally:
            self.close()

    def start(self, offer):
        self.thread = Thread(target=self._listen, args=(offer,), daemon=True)
        self.thread.start()
        if not self.ready.wait(1) or not self.registered:
            self.stop()
            raise RuntimeError("Clipboard listener registration failed")

    def _listen(self, offer):
        self.window = self.create(0, "STATIC", "", 0, 0, 0, 0, 0, w.HWND(-3), None, self.instance(None), None)
        self.registered = bool(self.window and self.add(self.window))
        self.ready.set()
        try:
            if self.registered:
                message = w.MSG()
                while not self.stopping.is_set() and self.message(ctypes.byref(message), None, 0, 0) > 0:
                    if message.message == STOP:
                        break
                    if message.message == UPDATE:
                        offer(self.identity(), time.monotonic())
        finally:
            if self.registered:
                self.remove(self.window)
            if self.window:
                self.destroy(self.window)
                self.window = None

    def stop(self):
        self.stopping.set()
        if self.window:
            self.post(self.window, STOP, 0, 0)
        if self.thread:
            self.thread.join(1)
            if self.thread.is_alive():
                raise RuntimeError("Clipboard listener failed to stop")
        if self.chrome_handle:
            self.close_handle(self.chrome_handle)
            self.chrome_handle = None
