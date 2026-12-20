// Offscreen FSR 3.1.4 upscaling for one trusted D3D12 test profile.
#ifndef LAB_SR_H_
#define LAB_SR_H_

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct LabSr LabSr;
struct ID3D12Device;
struct ID3D12GraphicsCommandList;
struct ID3D12Resource;

// Zero means success. On failure the high byte is the stage. The low 24 bits
// contain the SDK error or HRESULT with its high byte removed.
enum LabSrStage {
    LAB_SR_ARGUMENT = 0x01,
    LAB_SR_ALLOCATION = 0x02,
    LAB_SR_INTERFACE = 0x03,
    LAB_SR_SHARED_CONTEXT = 0x04,
    LAB_SR_UPSCALER_CONTEXT = 0x05,
    LAB_SR_UPSCALER_DESCRIPTIONS = 0x07,
    LAB_SR_DILATED_DEPTH = 0x0b,
    LAB_SR_DILATED_MOTION = 0x0c,
    LAB_SR_PREVIOUS_DEPTH = 0x0d,
    LAB_SR_LIST = 0x10,
    LAB_SR_COLOR = 0x11,
    LAB_SR_DEPTH = 0x12,
    LAB_SR_MOTION = 0x13,
    LAB_SR_OUTPUT = 0x14,
    LAB_SR_HISTORY = 0x15,
    LAB_SR_UPSCALE = 0x20
};

// One history per DIRECT queue. Serialize CPU calls. Use the versioned
// clear-descriptor patch. Retain the four external resources and the
// list through completion. Wait for the oldest submission before recording
// a third outstanding frame and for all pending uses before destruction.
uint32_t LabSrCreate(struct ID3D12Device* device, LabSr** out);
void LabSrDestroy(LabSr* context);

// Accumulation shader permutation. 16 allows mixed FP16/FP32, 32 uses FP32,
// and 0 means unavailable. The SDK selects the permutation for the device.
uint32_t LabSrGetArithmetic(const LabSr* context);

// Record on a dedicated open list. Inputs are initialized NON_PIXEL_SHADER_RESOURCE
// textures and the initialized destination is UNORDERED_ACCESS. These states
// are preserved on success. Descriptor heaps, root signature and PSO change.
// Supply 1280x720 tone-mapped linear RGBA16F, R32F perspective depth (0.1 to
// 100, 41 degrees vertical), and RG16F current-to-previous unjittered motion
// in source pixels. Destination is 1920x1080 RGBA16F. Jitter is the projected
// geometry offset in source pixels, opposite the ray sample displacement.
// First use always resets. Use reset=1 for camera cuts and a new context for
// independent sequences. A failure at stage 0x20 or above invalidates this
// history and command list. Discard the list without submitting it.
uint32_t LabSrRecord(LabSr* context,
                     struct ID3D12GraphicsCommandList* list,
                     struct ID3D12Resource* color,
                     struct ID3D12Resource* depth,
                     struct ID3D12Resource* motion,
                     struct ID3D12Resource* dst,
                     float jitterX,
                     float jitterY,
                     uint32_t reset);

#ifdef __cplusplus
}
#endif

#endif  // LAB_SR_H_
