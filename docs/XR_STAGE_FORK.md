# XR Stage fork of 0.9.1

XR Stage uses the npm release of `@yohawing/three-mmd-loader` plus a patch derived from this fork's built `dist/`. The base is **npm `0.9.1` / upstream `v0.9.1` (`6d53bd1`)**. Keep the published entry points, dependency contract and mmd-anim/Bullet binaries; the extra stage APIs live in this source tree.

## Sync policy

- Start each update from the latest **published** upstream release that passes the stage's checks. Verify the npm version and corresponding tag/commit; an open release PR or a newer development branch is not a new baseline.
- Keep fork-specific changes in TypeScript here. An individually verified upstream fix can be backported with `git cherry-pick -x`; keep its tests and provenance. When the next release includes an equivalent fix, verify coverage before dropping the backport.
- Build here with `npm run build` and that release's matching artifacts. Generate the stage patch against a clean copy of the published package and compare the resulting **entire `dist/` tree** to the fork build, including added files. Normalize CRLF to LF for `.js` and `.d.ts` comparisons; compare binary assets byte for byte. Recheck the export map and run the fork and stage tests before adopting the update.

## Changes now supplied by upstream

The shared material/outline geometry fix [`3f3c82a`](https://github.com/yohawing/three-mmd-loader/commit/3f3c82a3fc881bd3803276ad3a2e1335e5dc5a33), rigid-body range queries and r186/r187 TSL self-shadow compatibility are in 0.9.0. Keep their upstream implementations. Outside draw callbacks, read the proxy's `start` and `count` from `userData.mmdMaterialRenderProxy` or `userData.mmdOutlineProxy`, not the shared geometry's `drawRange`.

0.9.1 supplies shared skeleton sync ([#48](https://github.com/yohawing/three-mmd-loader/pull/48)) and PMX material morphs in both renderers ([#51](https://github.com/yohawing/three-mmd-loader/pull/51), shipped via [#52](https://github.com/yohawing/three-mmd-loader/pull/52)). The loaded-model facade runs the upstream material sync after the active evaluator and applies the fork's UV sync separately.

The native source pin is `mmd-anim v0.5.7` (`ea8153c`), with [empty Bullet manifold skipping](https://github.com/yohawing/mmd-anim/pull/73). Both WASM binaries and the generated bindings come from the integrity-checked 0.9.1 package. SHA-256: parser `143cdb90c49148db3936292eed2b2bec0d02d413eb55aec31fef9073043c6347`; classic and worker Bullet `7b855c741525910a97973f7ee070732af759a761b4c79d0d355a1a1476205717`.

## Retained XR Stage extensions

- **Contact queries:** `debugPhysicsContactsForRigidBodyRange(first, count)` returns contacts involving either body in the half-open range. The native debug buffer is still collected in full. `readRigidBodyCenters(indices, out)` reads XYZ triples in the requested order. Only use `out` if the call returns `true`.
- **Switching physics:** `ThreeMmdLoader.createDetachedRuntime(context)` uses the loader's existing runtime selection. `model.exchangeRuntime(next)` changes the evaluator used by the loaded mesh's animation and update methods, returning the old evaluator. The caller manages animation rebinding and disposal of the old evaluator.
- **Animation:** CCD iterations compose the active chains and their ancestors. On the JS runtime, `captureStageSnapshots: false` skips intermediate debug copies; `coalescePhysicsWorldUpdates: true` can also defer intermediate matrix propagation to the active external physics pass. Neither option changes the default debugging behaviour.
- **Timing:** `onPhysicsPoseWork` measures animation/IK, input preparation, backend, and writeback. Bullet's `onStepWork` breaks down successful calls into input, native world step, and output; a reset/seed has no world-step time. Loader `performance: { enabled: false, onMeasure }` reports timings without filename-bearing global User Timing marks.
- **Material alpha:** geometry-aware scans reuse alpha samples for shared decoded images while classifying each material's UVs separately. A caller can also supply `localPngAlphaTiles` for repeated loads of the same local PNG `File`. Default GPU textures remain model-owned, not shared between models.
- **UV morphs:** after `model.update()` or `updateAsync()`, apply standard/additional UV offsets to the bound attributes, including split geometry. Held UV weights do not dirty the attribute again. The facade consumes expanded weights; supply direct manual input to the evaluator with `morphOverrides`.
- **PMX SubTexture (sphere mode 3):** WebGL and TSL sample the evaluated `uv1.xy`. The texel modulates surface RGB before specular and its alpha participates in the surface cutoff. A missing UV channel samples `(0,0)`; a missing texture disables the layer. Texture-based sphere modes 1 and 2 keep their view-normal sampler. See the [coordinate and composition reference](https://github.com/takahirox/three-mmd-loader/blob/21c18d58f2d05e28efd8c3caa6c96ec151fc56e4/docs/subtexture.md).
- **Animated outlines:** Reserve an authored outline if an additive material morph can make its initial width or alpha visible. The evaluated opacity and width control drawing; the author's edge-off flag still prevents the outline.
- **Editable TSL diffuse maps:** each textured material exposes its per-slot sampler and evaluated diffuse texture factor in `userData.mmdTslDiffuse`. Replacing the sampler's texture retains upstream color and opacity graphs, including sphere alpha; optional lighting styles can reuse the evaluated texture factor.
- **Large skeletons on r187 WebGPU:** the attach check admits skeletons that fit Three's aligned bone texture when they exceed the uniform limit. Three chooses and owns the palette; the loader never rewrites bone indices or creates a second texture. Older revisions keep the uniform capacity check.
- **TSL SDEF:** body, outline and shadow draws use the same rig-space SDEF deformation before the material's live `positionNode`. The authored CPU attributes and bone indices remain available for contact queries. The GPU's SDEF center and offsets share one interleaved vertex buffer; ordinary BDEF models retain Three's vertex setup.
- **XR rendering policy:** the game disables the dedicated MMD self-shadow pass in XR and removes its shadow-only proxy. This is independent of 0.9.0's support for running the pass on r187.
