# ve-export-screen



<!-- Auto Generated Below -->


## Overview

The editor's export screen for a video built outside `ve-editor`: a template studio whose Make
video renders the post it plays, say. The same show the editor's Next opens - the light round the
phone's own camera, the drop that becomes the ring, the post's timeline dripping into it as the
figure climbs, Cancel, and the ticked disc it ends on - drawn by the same [ExportShow], with the
post playing in the ring as the editor's does ([RingPicture]).

The host runs the render and says how far it has got ([progress]). It places this element over
its own screen as the render starts and takes it away once it is over:

- done: [complete] floods and ticks the ring and resolves at the hand-over with where the disc
  is, which a host whose next screen shows the video passes on as `VideoEditorResult.handOver`;
- called off: Cancel emits [veExportCancel] and nothing else. The host stops its render and calls
  [cancel], which folds the screen away and resolves once its own screen is in view again;
- failed: the host takes the element away at once, as the editor takes its screen away for the
  question it asks.

The post plays in the ring from the top, round again, with nothing heard, while the host's own
preview stands still where it was ([EditorStore.heldAtMs]); the playhead goes back where it was
once the screen is done with. Less motion asked for, or a device short of memory
([wantsLightShow]), keeps a still in the ring instead.

## Properties

| Property           | Attribute  | Description                                                                                              | Type                                | Default     |
| ------------------ | ---------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------- | ----------- |
| `ctx` _(required)_ | --         | The editing core whose post is being built: what drips, what the ring plays, and the host's platform.    | `EditorContext`                     | `undefined` |
| `preview`          | --         | The preview the post plays in under the screen, whose picture the ring shows. None leaves the ring dark. | `HTMLVePreviewElement \| undefined` | `undefined` |
| `progress`         | `progress` | How far the video is built, 0..1.                                                                        | `number`                            | `0`         |


## Events

| Event            | Description                                                                                    | Type                |
| ---------------- | ---------------------------------------------------------------------------------------------- | ------------------- |
| `veExportCancel` | Cancel was pressed. The host stops its render and calls [cancel], which folds the screen away. | `CustomEvent<void>` |


## Methods

### `cancel() => Promise<void>`

Called off: the ring folds, bursts and flies home, and the screen lifts. Resolves once the host's
own screen is in view again, which is when the host takes the element away. Nothing once the
screen has started to end.

#### Returns

Type: `Promise<void>`



### `complete() => Promise<ExportHandOver | null>`

The video is done: once what is falling has landed, the ring floods and ticks, and this resolves
at the hand-over with where the ticked disc is in the viewport. Null when the screen drew nothing
to hand over from, or was already ending.

#### Returns

Type: `Promise<ExportHandOver | null>`




----------------------------------------------

*Built with [StencilJS](https://stenciljs.com/)*
