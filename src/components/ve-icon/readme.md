# ve-icon



<!-- Auto Generated Below -->


## Overview

One glyph, drawn from the shapes inlined in `src/icons`.

It is `ion-icon`'s shape without `ion-icon`: an element that takes its size from the font size it
inherits and its colour from the text around it, so a button styles its icon the way it styles
its label. The shape is kept because the editor is already written to it. Fifteen of its
stylesheets size an icon with `font-size` and no two of them agree on the number, from 34px on
the play button to 14px on a preview handle, so a `size` prop would mean rewriting every one of
them into a second vocabulary that only icons speak.

Every instance in the editor is decorative - the glyph sits inside a button that already carries
its name - so an icon is hidden from the accessibility tree unless it is given a `label`.

## Properties

| Property            | Attribute | Description                                                                                                                                                                                                                                | Type                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Default     |
| ------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `label`             | `label`   | What a screen reader announces. Left unset, the element is `aria-hidden`, which is what nearly every use of an icon in this editor wants: the name is already on the button, and an icon that announces itself reads every tile out twice. | `string \| undefined`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `undefined` |
| `name` _(required)_ | `name`    | Which shape to draw. A name that is not in the map draws nothing, deliberately: `src/icons` has no fallback glyph, because a missing icon is a typo and an empty box is how it is noticed.                                                 | `"add" \| "animation-outline" \| "aperture-outline" \| "arrow-back" \| "arrow-down-circle-outline" \| "arrow-down-outline" \| "arrow-forward" \| "arrow-redo-outline" \| "arrow-undo-outline" \| "arrow-up-circle-outline" \| "arrow-up-outline" \| "ban-outline" \| "bookmark-outline" \| "build-outline" \| "call-outline" \| "chatbox-ellipses-outline" \| "checkmark" \| "chevron-back" \| "chevron-down" \| "close" \| "cloudy-outline" \| "color-fill-outline" \| "color-filter-outline" \| "color-palette-outline" \| "color-wand-outline" \| "contract-outline" \| "contrast-outline" \| "copy-outline" \| "create-outline" \| "crop-outline" \| "cut-outline" \| "cutout-outline" \| "disc-outline" \| "download-outline" \| "duplicate-outline" \| "expand-outline" \| "eye-off-outline" \| "eye-outline" \| "female-outline" \| "grid-outline" \| "happy" \| "happy-outline" \| "image" \| "image-outline" \| "link-outline" \| "male-outline" \| "megaphone-outline" \| "mic" \| "mic-outline" \| "musical-note" \| "musical-note-outline" \| "musical-notes-outline" \| "options-outline" \| "pause" \| "pencil" \| "pencil-outline" \| "people" \| "people-outline" \| "play" \| "play-skip-back-outline" \| "play-skip-forward-outline" \| "repeat-outline" \| "resize-outline" \| "scan-outline" \| "search-outline" \| "smooth-outline" \| "sparkles" \| "sparkles-outline" \| "speedometer-outline" \| "sunny-outline" \| "swap-horizontal-outline" \| "swap-vertical-outline" \| "text" \| "text-outline" \| "thermometer-outline" \| "time-outline" \| "track-outline" \| "transition" \| "transition-outline" \| "trash-outline" \| "trim-outline" \| "videocam-outline" \| "volume-high" \| "volume-high-outline" \| "volume-mute"` | `undefined` |


## Dependencies

### Used by

 - [ve-adjust-sheet](../ve-adjust-sheet)
 - [ve-animation-sheet](../ve-animation-sheet)
 - [ve-audio-effects-sheet](../ve-audio-effects-sheet)
 - [ve-crop-sheet](../ve-crop-sheet)
 - [ve-cutout-sheet](../ve-cutout-sheet)
 - [ve-editor](../ve-editor)
 - [ve-focus-sheet](../ve-focus-sheet)
 - [ve-layout-sheet](../ve-layout-sheet)
 - [ve-preview](../ve-preview)
 - [ve-sheet](../ve-sheet)
 - [ve-slip-sheet](../ve-slip-sheet)
 - [ve-sound-sheet](../ve-sound-sheet)
 - [ve-sticker-sheet](../ve-sticker-sheet)
 - [ve-text-sheet](../ve-text-sheet)
 - [ve-timeline](../ve-timeline)
 - [ve-toolbar](../ve-toolbar)
 - [ve-track-sheet](../ve-track-sheet)
 - [ve-volume-sheet](../ve-volume-sheet)

### Graph
```mermaid
graph TD;
  ve-adjust-sheet --> ve-icon
  ve-animation-sheet --> ve-icon
  ve-audio-effects-sheet --> ve-icon
  ve-crop-sheet --> ve-icon
  ve-cutout-sheet --> ve-icon
  ve-editor --> ve-icon
  ve-focus-sheet --> ve-icon
  ve-layout-sheet --> ve-icon
  ve-preview --> ve-icon
  ve-sheet --> ve-icon
  ve-slip-sheet --> ve-icon
  ve-sound-sheet --> ve-icon
  ve-sticker-sheet --> ve-icon
  ve-text-sheet --> ve-icon
  ve-timeline --> ve-icon
  ve-toolbar --> ve-icon
  ve-track-sheet --> ve-icon
  ve-volume-sheet --> ve-icon
  style ve-icon fill:#f9f,stroke:#333,stroke-width:4px
```

----------------------------------------------

*Built with [StencilJS](https://stenciljs.com/)*
