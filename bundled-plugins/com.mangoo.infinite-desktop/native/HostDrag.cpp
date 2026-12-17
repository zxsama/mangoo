#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <commctrl.h>
#include <cstdint>
#include <new>

namespace {
// Keep the exact physical rectangle returned by a cancelled WM_MOVING.
// USER32 can replay it during the next move as well as on release, after
// the host and its surfaces have already been moved together.
struct Drag {
    RECT previous;
    bool armed;
    bool released;
};

bool IsReplay(HWND host, const RECT& before, const WINDOWPOS& next, RECT& now) {
    if ((next.flags & (SWP_NOMOVE | SWP_HIDEWINDOW)) || next.x != before.left || next.y != before.top)
        return false;
    if (GetAsyncKeyState(VK_ESCAPE) < 0 ||
        IsZoomed(host) || IsIconic(host) || !GetWindowRect(host, &now))
        return false;
    const int width = before.right - before.left;
    const int height = before.bottom - before.top;
    return now.right - now.left == width && now.bottom - now.top == height &&
        ((next.flags & SWP_NOSIZE) || (next.cx == width && next.cy == height));
}

LRESULT CALLBACK Track(HWND host, UINT message, WPARAM w, LPARAM l, UINT_PTR id, DWORD_PTR data) {
    auto* drag = reinterpret_cast<Drag*>(data);
    switch (message) {
    case WM_MOVING:
    case WM_SIZING:
    case WM_CANCELMODE:
        // Only the next accepted will-move may arm the guard again.
        drag->armed = false;
        break;
    case WM_CAPTURECHANGED:
        drag->released = true;
        break;
    case WM_WINDOWPOSCHANGING:
        // Cross-thread placement can legitimately return to this same point.
        if (drag->armed && l && (drag->released ? GetAsyncKeyState(VK_LBUTTON) >= 0 :
            GetCapture() == host && InSendMessageEx(nullptr) == ISMEX_NOSEND)) {
            auto& next = *reinterpret_cast<WINDOWPOS*>(l);
            RECT now;
            if (IsReplay(host, drag->previous, next, now)) {
                // Even a no-op can overwrite a concurrent batch between
                // WM_WINDOWPOSCHANGING and WM_WINDOWPOSCHANGED.
                next.x = now.left;
                next.y = now.top;
                next.flags |= SWP_NOMOVE;
                if (!EqualRect(&now, &drag->previous) || drag->released) drag->armed = false;
            }
        }
        break;
    case WM_EXITSIZEMOVE:
    case WM_NCDESTROY:
        if (RemoveWindowSubclass(host, Track, id)) delete drag;
        break;
    }
    return DefSubclassProc(host, message, w, l);
}

bool Arm(HWND host) {
    if (!host || GetWindowThreadProcessId(host, nullptr) != GetCurrentThreadId() || GetCapture() != host)
        return false;
    DWORD_PTR data = 0;
    GetWindowSubclass(host, Track, 1, &data);
    auto* drag = reinterpret_cast<Drag*>(data);
    if (!drag) {
        drag = new (std::nothrow) Drag{};
        if (!drag || !SetWindowSubclass(host, Track, 1, reinterpret_cast<DWORD_PTR>(drag))) {
            delete drag;
            return false;
        }
    }
    drag->released = false;
    drag->armed = GetWindowRect(host, &drag->previous) != FALSE;
    return drag->armed;
}

// Resolve only the stable Node-API entry points from the running x64 host.
// The same module is used by Electron and the build-time Node check.
using Env = struct napi_env__*;
using Value = struct napi_value__*;
using Info = struct napi_callback_info__*;
using Callback = Value (*)(Env, Info);
template <class Function> Function Api(const char* name) {
    return reinterpret_cast<Function>(GetProcAddress(GetModuleHandleW(nullptr), name));
}
const auto args = Api<int (*)(Env, Info, size_t*, Value*, Value*, void**)>("napi_get_cb_info");
const auto integer = Api<int (*)(Env, Value, uint64_t*, bool*)>("napi_get_value_bigint_uint64");
const auto boolean = Api<int (*)(Env, bool, Value*)>("napi_get_boolean");

Value ArmDrag(Env env, Info info) {
    size_t count = 1;
    Value arg = nullptr, result = nullptr;
    uint64_t handle = 0;
    bool exact = false;
    bool armed = !args(env, info, &count, &arg, nullptr, nullptr) && count == 1 &&
        !integer(env, arg, &handle, &exact) && exact && Arm(reinterpret_cast<HWND>(handle));
    boolean(env, armed, &result);
    return result;
}
}

extern "C" __declspec(dllexport) Value napi_register_module_v1(Env env, Value exports) {
    auto create = Api<int (*)(Env, const char*, size_t, Callback, void*, Value*)>("napi_create_function");
    Value fn = nullptr;
    if (create && args && integer && boolean && !create(env, "armDrag", 7, ArmDrag, nullptr, &fn)) return fn;
    return exports;
}
