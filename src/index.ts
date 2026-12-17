/**
 * `capacitor-video-kit/ui`: the editor's public surface, everything in it that is not a component.
 *
 * It is a subpath rather than the package root because the root is the Capacitor plugin, which a
 * React or Vue host never wants and which imports `@capacitor/core` statically. Nothing here does.
 *
 * The editor is ONE element. A host places `<ve-editor>`, sets four properties on it and listens
 * for two events; everything else in this package is something that element renders.
 *
 * ```ts
 * import { installEditorFonts, setEditorAssetPath } from 'capacitor-video-kit/ui';
 * import { defineCustomElement } from 'capacitor-video-kit/dist/components/ve-editor.js';
 *
 * defineCustomElement();                 // ve-editor, and with it the other twenty eight tags
 * setEditorAssetPath('/video-editor/');  // where this package's `assets` directory is served
 * void installEditorFonts();             // the faces the render burns into the finished video
 *
 * const editor = document.createElement('ve-editor');
 * editor.sources = clips;                // the sources the step before left
 * editor.manifest = previousEdit;        // optional, when stepping back into an edit
 * editor.maxSources = 100;
 * editor.host = { media, render, platform };
 * editor.addEventListener('veDone', (event) => post(event.detail));
 * editor.addEventListener('veCancel', () => back());
 * document.body.append(editor);
 * ```
 *
 * Defining that one tag is all the registration there is: under `dist-custom-elements` a
 * component's generated `defineCustomElement` also defines every tag it renders, transitively. A
 * React, Vue or Angular host uses the wrapper for its framework instead, and a page with no build
 * step uses `capacitor-video-kit/loader`.
 *
 * The component classes themselves are deliberately not exported from here, because those three
 * doors are what a host actually uses and a fourth one that needs `@stencil/core` at the call site
 * is not a door. The element's own property and event types are here all the same, through the
 * generated `components.d.ts` at the bottom of this file.
 *
 * What else belongs here: the host interface the editor is handed, the types a caller needs to read
 * a result, the editor's own state for a host that wants to drive it from outside, the catalogues
 * the sheets are built from, the two functions that have to run before the editor renders, and the
 * few helpers a Capacitor host writes around the editor that need no Capacitor import. The
 * manifest itself - `EditManifest` and the edit operations over it - is the contract the Swift and
 * Kotlin engines are written against, so it lives at `capacitor-video-kit` and `capacitor-video-kit/editor`
 * rather than here.
 */

/*
 * What the host supplies. Only the resolver, the browser defaults and the back button over Ionic's
 * `Platform` are values; the rest is the shape a host implements.
 */
export type {
  CatalogueSound,
  ConfirmRequest,
  EditorCancelReason,
  EditorCutout,
  EditorEditingOptions,
  EditorEncodeSupport,
  EditorInsets,
  EditorKeyboardHost,
  EditorMediaHost,
  EditorOutputOptions,
  EditorPlatformHost,
  EditorRenderHost,
  EditorSoundCatalogue,
  EditorSoundLibrary,
  EditorSnapshot,
  EditorSource,
  EditorVoiceHost,
  HapticKind,
  PickedAudio,
  PickedImage,
  PickedMediaFile,
  ReleaseRequest,
  RenderFailureCode,
  RenderRequest,
  ResolvedEditingOptions,
  ResolvedEditorHost,
  ResolvedOutputOptions,
  ResolvedPlatformHost,
  SavedSound,
  SoundCategory,
  ThumbnailRequest,
  VideoEditorHost,
  VideoEditorResult,
  ExportHandOver,
} from './host/host.types';
export { RenderFailedError } from './host/host.types';
export { browserMediaHost, browserSoundLibrary, envSafeAreaInsets, pickMediaFiles, resolveEditorHost, visualViewportKeyboard } from './host/defaults';
export { installEditorFonts } from './host/fonts';
export { registerBackHandlerWith, type PrioritisedBackButton } from './host/back-button';

/*
 * What a Capacitor host's own pickers and drafts need around the editor and call no plugin for, so
 * here rather than at the root, where only what imports `@capacitor/core` has to be: a file read the
 * way a WebView has to read one, a voiceover take the same way and typed as the recorder writes it,
 * and a cancel told from a failure for `@capawesome/capacitor-file-picker`. The root's
 * `probeMediaDuration` is the one that asks the composer.
 */
export { readFileBlob, readVoiceTake } from './host/read-file';
export { filePickerCancelled } from './host/file-picker';

/*
 * The face finder's files, for a host whose editor runs on the browser defaults above rather than on
 * `composerMediaHost()`, and so has no reason to reach the root: where its model is, and the call that
 * fetches its files ahead of their first use. The root exports the same two, and either reaches the one
 * finder a page has: the root's copy of it, this entry's and the standalone elements' all go by what any
 * of them is told (`faces.ts` says how), so a host calls whichever it already imports from.
 */
export { configureWebFaces, prepareFaceFinder } from './video-composer/web/faces';
export type { WebFacesFiles } from './video-composer/web/faces';
export { PUBLIC_FACE_FILES, faceFilesIn } from './video-composer/web/face-files';
export type { FaceFilesSource } from './video-composer/web/face-files';

/*
 * The reader the timeline draws a clip's sound with, for a host that wants to measure a picked
 * clip's sound itself before the editor opens - where in it the loudest thing happens, say - with
 * the same reader the timeline uses: one byte per [WAVEFORM_STEP_MS] of source, from the streamed
 * read of the audio track alone, and null for anything it cannot read. Asked of the URL `EditorMedia`
 * asks it of (a clip's `playbackUrl`, else `platform.fileUrl` of its `sourcePath`), the answer is the
 * waveform the timeline will draw.
 */
export { extractPeaks, WAVEFORM_STEP_MS, type Peaks } from './web-runtime/waveform';

/* The editor's own state, for a host that wants to read the edit or drive it from outside. */
export type { EditorPanel, EditorPlayer, EditorSelection, Filmstrip, OverlayBitmap, ToolbarMode, VolumeTarget } from './state/editor.types';
export { EditorStore, type PreviewVideoLayer } from './state/editor-store';
export { EditorMedia } from './state/editor-media';
export type { EditorContext } from './bridge/editor-context';
export { OverlayBitmaps } from './state/overlay-bitmap';
export { createEditorRasterContext } from './state/editor-raster-context';
export { computedWith } from './state/computed-with';

/* The catalogues the sheets are built from, so a host can search or preselect without the UI. */
export { STICKERS, STICKER_CATEGORIES, stickerById, stickerUrl, type StickerAsset, type StickerCategory } from './data/stickers';
export { DEFAULT_TEXT_STYLE_ID, TEXT_STYLES, TEXT_STYLE_CATEGORIES, textStyleById, type TextStyleCategory, type TextStyleEntry } from './data/text-styles';
export { EMOJI_GROUPS, searchEmoji, type EmojiGroup, type EmojiItem } from './data/emoji';

/*
 * Where the package's own files are served from. A wrapper consumer has to call this: the
 * standalone build the wrappers render starts with no resources URL at all, and `host/asset-path.ts`
 * says why the base cannot simply be Stencil's.
 */
export { setEditorAssetPath } from './host/asset-path';

export type * from './components.d.ts';
