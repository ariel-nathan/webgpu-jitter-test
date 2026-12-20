// Offscreen, queue-ordered temporal upscaling for one fixed, trusted profile.
// Uses the FSR 3.1.4 component API in FidelityFX SDK v1.1.4, with no swapchain or UI.
#include "LabSr.h"

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <d3d12.h>
#include <wrl/client.h>

#include <FidelityFX/host/backends/dx12/ffx_dx12.h>
#include <FidelityFX/host/ffx_fsr3upscaler.h>

#include <array>
#include <cmath>
#include <cstddef>
#include <memory>
#include <new>
#include <type_traits>

namespace {
using Microsoft::WRL::ComPtr;
using Stage = LabSrStage;
constexpr FfxDimensions2D kDisplay{1920, 1080};
constexpr FfxDimensions2D kRender{1280, 720};
constexpr FfxSurfaceFormat kColor = FFX_SURFACE_FORMAT_R16G16B16A16_FLOAT;
constexpr size_t kContexts = 1 + FFX_FSR3UPSCALER_CONTEXT_COUNT;
static_assert(FFX_FSR3UPSCALER_VERSION_MAJOR == 3 && FFX_FSR3UPSCALER_VERSION_MINOR == 1 &&
              FFX_FSR3UPSCALER_VERSION_PATCH == 4);
static_assert(FFX_SDK_VERSION_MAJOR == 1 && FFX_SDK_VERSION_MINOR == 1 && FFX_SDK_VERSION_PATCH == 4);
static_assert(FFX_MAX_QUEUED_FRAMES >= 4);

uint32_t Error(Stage stage, int32_t detail) {
    return (static_cast<uint32_t>(stage) << 24) | (static_cast<uint32_t>(detail) & 0x00ffffffu);
}

// v1.1.4 copies the interface by value into the effect. Keep one observer
// immediately before its scratch buffer, without changing any SDK structures.
// Capture the first backend error even when dispatch ignores a callback result.
struct alignas(std::max_align_t) Observer {
    FfxInterface original{};
    FfxErrorCode failure = FFX_OK;
    bool created = false;
    uint32_t arithmetic = 0;

    static Observer& From(FfxInterface* api) {
        auto* start = static_cast<std::byte*>(api->scratchBuffer) - sizeof(Observer);
        return *std::launder(reinterpret_cast<Observer*>(start));
    }

    FfxErrorCode Note(FfxErrorCode result) {
        if (failure == FFX_OK) {
            failure = result;
        }
        return failure;
    }

    static FfxErrorCode Create(FfxInterface* api, FfxEffect effect,
                               FfxEffectBindlessConfig* config, FfxUInt32* id) {
        auto& self = From(api);
        auto result = self.original.fpCreateBackendContext(api, effect, config, id);
        // Context creation can fail after the effect acquired its backend slot.
        self.created = result == FFX_OK && effect == FFX_EFFECT_FSR3UPSCALER;
        return self.Note(result);
    }

    static FfxErrorCode Pipeline(FfxInterface* api, FfxEffect effect, FfxPass pass,
                                 uint32_t options, const FfxPipelineDescription* desc,
                                 FfxUInt32 id, FfxPipelineState* pipeline) {
        auto& self = From(api);
        const auto result = self.original.fpCreatePipeline(api, effect, pass, options,
                                                           desc, id, pipeline);
        if (result == FFX_OK && effect == FFX_EFFECT_FSR3UPSCALER &&
            pass == FFX_FSR3UPSCALER_PASS_ACCUMULATE) {
            // FSR3UPSCALER_SHADER_PERMUTATION_ALLOW_FP16 in the pinned
            // ffx_fsr3upscaler_private.h. Observe the SDK's selected flags.
            constexpr uint32_t kAllowFp16 = 1u << 7;
            self.arithmetic = (options & kAllowFp16) ? 16u : 32u;
        }
        return self.Note(result);
    }

    template <auto Member, typename... Args>
    static FfxErrorCode Checked(FfxInterface* api, Args... args) {
        auto& self = From(api);
        if (self.failure != FFX_OK) {
            // Never submit an incomplete sequence of GPU jobs.
            return self.failure;
        }
        return self.Note((self.original.*Member)(api, args...));
    }

    void Observe(FfxInterface& api) {
        original = api;
        api.fpCreateBackendContext = Create;
        api.fpCreatePipeline = Pipeline;
        api.fpGetDeviceCapabilities = Checked<&FfxInterface::fpGetDeviceCapabilities>;
        api.fpCreateResource = Checked<&FfxInterface::fpCreateResource>;
        api.fpRegisterResource = Checked<&FfxInterface::fpRegisterResource>;
        api.fpStageConstantBufferDataFunc = Checked<&FfxInterface::fpStageConstantBufferDataFunc>;
        api.fpScheduleGpuJob = Checked<&FfxInterface::fpScheduleGpuJob>;
        api.fpExecuteGpuJobs = Checked<&FfxInterface::fpExecuteGpuJobs>;
        api.fpUnregisterResources = Checked<&FfxInterface::fpUnregisterResources>;
    }
};
static_assert(std::is_trivially_destructible_v<Observer>);

bool SameDevice(ID3D12DeviceChild* resource, IUnknown* device) {
    ComPtr<IUnknown> owner;
    return resource && SUCCEEDED(resource->GetDevice(IID_PPV_ARGS(&owner))) && owner.Get() == device;
}

bool Wrap(ID3D12Resource* resource, IUnknown* device, FfxDimensions2D size,
          DXGI_FORMAT format, DXGI_FORMAT typeless, FfxSurfaceFormat view,
          const wchar_t* name, bool output, FfxResource* wrapped) {
    if (!SameDevice(resource, device)) {
        return false;
    }
    const auto desc = resource->GetDesc();
    if (desc.Dimension != D3D12_RESOURCE_DIMENSION_TEXTURE2D || desc.Width != size.width ||
        desc.Height != size.height || desc.DepthOrArraySize != 1 || desc.MipLevels != 1 ||
        desc.SampleDesc.Count != 1 || desc.SampleDesc.Quality != 0 ||
        desc.Layout != D3D12_TEXTURE_LAYOUT_UNKNOWN ||
        (desc.Format != format && desc.Format != typeless) ||
        (desc.Flags & D3D12_RESOURCE_FLAG_DENY_SHADER_RESOURCE) ||
        (output && !(desc.Flags & D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS))) {
        return false;
    }
    auto shape = ffxGetResourceDescriptionDX12(resource);
    // Select the typed view explicitly for Dawn's typeless allocations.
    shape.format = view;
    *wrapped = ffxGetResourceDX12(resource, shape, name,
                                output ? FFX_RESOURCE_STATE_UNORDERED_ACCESS
                                       : FFX_RESOURCE_STATE_COMPUTE_READ);
    return true;
}

enum Surface : size_t { DilatedDepth, DilatedMotion, PreviousDepth, Count };

}  // namespace

struct LabSr {
    ComPtr<IUnknown> device;
    std::unique_ptr<std::byte[]> scratch;
    Observer* observer = nullptr;
    FfxInterface backend{};
    FfxUInt32 sharedId = 0;
    bool sharedCreated = false;
    alignas(16) FfxFsr3UpscalerContext upscaler{};
    std::array<FfxResourceInternal, Count> allocations{};
    std::array<FfxResource, Count> surfaces{};
    bool first = true;
    bool invalid = false;

    ~LabSr() noexcept {
        // The SDK drops borrowed external registrations before releasing its
        // own resources. Our three shared surfaces are destroyed afterwards.
        if (observer && observer->created) {
            ffxFsr3UpscalerContextDestroy(&upscaler);
        }
        if (sharedCreated) {
            for (const auto allocation : allocations) {
                if (allocation.internalIndex != 0) {
                    backend.fpDestroyResource(&backend, allocation, sharedId);
                }
            }
            backend.fpDestroyBackendContext(&backend, sharedId);
        }
    }

    uint32_t Init(ID3D12Device* source, Stage& stage) {
        const auto identity = source->QueryInterface(IID_PPV_ARGS(&device));
        if (FAILED(identity)) {
            return Error(stage, identity);
        }
        stage = LAB_SR_ALLOCATION;
        const size_t bytes = ffxGetScratchMemorySizeDX12(kContexts);
        if (bytes == 0 || bytes > SIZE_MAX - sizeof(Observer)) {
            return Error(stage, E_OUTOFMEMORY);
        }
        scratch = std::make_unique<std::byte[]>(sizeof(Observer) + bytes);
        observer = new (scratch.get()) Observer{};

        stage = LAB_SR_INTERFACE;
        auto result = ffxGetInterfaceDX12(&backend, ffxGetDeviceDX12(source),
                                          scratch.get() + sizeof(Observer), bytes, kContexts);
        if (result != FFX_OK) {
            return Error(stage, result);
        }
        if (backend.fpGetSDKVersion(&backend) != FFX_SDK_MAKE_VERSION(1, 1, 4)) {
            return Error(stage, FFX_ERROR_INVALID_VERSION);
        }

        // The backend needs a slot for the application-owned intermediate
        // textures, plus a second one for the upscaler's private state.
        stage = LAB_SR_SHARED_CONTEXT;
        result = backend.fpCreateBackendContext(&backend, FFX_EFFECT_SHAREDAPIBACKEND,
                                                 nullptr, &sharedId);
        if (result != FFX_OK) {
            return Error(stage, result);
        }
        sharedCreated = true;
        observer->Observe(backend);

        stage = LAB_SR_UPSCALER_CONTEXT;
        FfxFsr3UpscalerContextDescription desc{};
        desc.backendInterface = backend;
        desc.maxRenderSize = kRender;
        desc.maxUpscaleSize = kDisplay;
        // Input color is [0,1] linear scRGB. Use conventional finite depth
        // and unjittered motion vectors at render resolution.
        desc.flags = 0;
        result = observer->Note(ffxFsr3UpscalerContextCreate(&upscaler, &desc));
        if (result != FFX_OK) {
            return Error(stage, result);
        }
        if (!observer->created || !observer->arithmetic) {
            return Error(stage, E_UNEXPECTED);
        }

        stage = LAB_SR_UPSCALER_DESCRIPTIONS;
        FfxFsr3UpscalerSharedResourceDescriptions shared{};
        result = ffxFsr3UpscalerGetSharedResourceDescriptions(&upscaler, &shared);
        if (result != FFX_OK) {
            return Error(stage, result);
        }
        // One set suffices on the ordered DIRECT queue. DX12 unregistration
        // restores all external states and orders UAV accesses between uses.
        const FfxCreateResourceDescription* descriptions[Count] = {
            &shared.dilatedDepth, &shared.dilatedMotionVectors, &shared.reconstructedPrevNearestDepth};
        constexpr Stage stages[Count] = {LAB_SR_DILATED_DEPTH, LAB_SR_DILATED_MOTION,
                                          LAB_SR_PREVIOUS_DEPTH};
        for (size_t i = 0; i < Count; ++i) {
            stage = stages[i];
            result = backend.fpCreateResource(&backend, descriptions[i], sharedId, &allocations[i]);
            if (result != FFX_OK) {
                return Error(stage, result);
            }
            surfaces[i] = backend.fpGetResource(&backend, allocations[i]);
            if (!surfaces[i].resource || surfaces[i].state != FFX_RESOURCE_STATE_UNORDERED_ACCESS) {
                return Error(stage, E_UNEXPECTED);
            }
        }
        return 0;
    }
};

extern "C" uint32_t LabSrCreate(ID3D12Device* device, LabSr** out) {
    if (!out) {
        return Error(LAB_SR_ARGUMENT, E_POINTER);
    }
    *out = nullptr;
    if (!device) {
        return Error(LAB_SR_ARGUMENT, E_POINTER);
    }
    Stage stage = LAB_SR_ALLOCATION;
    try {
        // Keep the large opaque SDK component context off the stack.
        auto context = std::make_unique<LabSr>();
        const auto error = context->Init(device, stage);
        if (error == 0) {
            *out = context.release();
        }
        return error;
    } catch (const std::bad_alloc&) {
        return Error(stage, E_OUTOFMEMORY);
    } catch (...) {
        return Error(stage, E_FAIL);
    }
}

extern "C" void LabSrDestroy(LabSr* context) {
    delete context;
}

extern "C" uint32_t LabSrGetArithmetic(const LabSr* context) {
    return context && !context->invalid ? context->observer->arithmetic : 0u;
}

extern "C" uint32_t LabSrRecord(LabSr* context, ID3D12GraphicsCommandList* list,
                                ID3D12Resource* color, ID3D12Resource* depth,
                                ID3D12Resource* motion, ID3D12Resource* dst,
                                float jitterX, float jitterY, uint32_t reset) {
    Stage stage = LAB_SR_ARGUMENT;
    try {
        if (!context || !list || !color || !depth || !motion || !dst) {
            return Error(stage, E_POINTER);
        }
        if (reset > 1 || !std::isfinite(jitterX) || !std::isfinite(jitterY) ||
            std::abs(jitterX) >= 0.5f || std::abs(jitterY) >= 0.5f ||
            color == depth || color == motion || color == dst || depth == motion ||
            depth == dst || motion == dst) {
            return Error(stage, E_INVALIDARG);
        }
        if (context->invalid) {
            return Error(LAB_SR_HISTORY, E_UNEXPECTED);
        }
        stage = LAB_SR_LIST;
        auto* device = context->device.Get();
        if (list->GetType() != D3D12_COMMAND_LIST_TYPE_DIRECT || !SameDevice(list, device)) {
            return Error(stage, E_INVALIDARG);
        }

        FfxFsr3UpscalerDispatchDescription dispatch{};
        stage = LAB_SR_COLOR;
        if (!Wrap(color, device, kRender, DXGI_FORMAT_R16G16B16A16_FLOAT,
                  DXGI_FORMAT_R16G16B16A16_TYPELESS, kColor, L"Current color", false, &dispatch.color)) {
            return Error(stage, E_INVALIDARG);
        }
        stage = LAB_SR_DEPTH;
        if (!Wrap(depth, device, kRender, DXGI_FORMAT_R32_FLOAT, DXGI_FORMAT_R32_TYPELESS,
                  FFX_SURFACE_FORMAT_R32_FLOAT, L"Depth", false, &dispatch.depth)) {
            return Error(stage, E_INVALIDARG);
        }
        stage = LAB_SR_MOTION;
        if (!Wrap(motion, device, kRender, DXGI_FORMAT_R16G16_FLOAT, DXGI_FORMAT_R16G16_TYPELESS,
                  FFX_SURFACE_FORMAT_R16G16_FLOAT, L"Motion", false, &dispatch.motionVectors)) {
            return Error(stage, E_INVALIDARG);
        }
        stage = LAB_SR_OUTPUT;
        if (!Wrap(dst, device, kDisplay, DXGI_FORMAT_R16G16B16A16_FLOAT,
                  DXGI_FORMAT_R16G16B16A16_TYPELESS, kColor, L"Upscaled color", true, &dispatch.output)) {
            return Error(stage, E_INVALIDARG);
        }

        dispatch.commandList = ffxGetCommandListDX12(list);
        dispatch.dilatedDepth = context->surfaces[DilatedDepth];
        dispatch.dilatedMotionVectors = context->surfaces[DilatedMotion];
        dispatch.reconstructedPrevNearestDepth = context->surfaces[PreviousDepth];
        dispatch.renderSize = kRender;
        dispatch.upscaleSize = kDisplay;
        // The sample displacement is the negative projected offset. FSR samples
        // at center - jitter and divides scaled motion by the render dimensions.
        dispatch.jitterOffset = {jitterX, jitterY};
        dispatch.motionVectorScale = {1.0f, 1.0f};
        dispatch.cameraNear = 0.1f;
        dispatch.cameraFar = 100.0f;
        dispatch.cameraFovAngleVertical = 41.0f * (3.141592654f / 180.0f);
        dispatch.viewSpaceToMetersFactor = 1.0f;
        dispatch.frameTimeDelta = 33.333f;  // Milliseconds between real source frames.
        // Use neutral exposure, empty reactive and composition masks, no RCAS.
        dispatch.preExposure = 1.0f;
        dispatch.enableSharpening = false;
        dispatch.reset = context->first || reset != 0;

        // Fail closed if the command list or temporal history may have changed.
        stage = LAB_SR_UPSCALE;
        context->invalid = true;
        const auto result = context->observer->Note(
            ffxFsr3UpscalerContextDispatch(&context->upscaler, &dispatch));
        if (result != FFX_OK) {
            return Error(stage, result);
        }
        context->first = false;
        context->invalid = false;
        return 0;
    } catch (const std::bad_alloc&) {
        return Error(stage, E_OUTOFMEMORY);
    } catch (...) {
        return Error(stage, E_FAIL);
    }
}
