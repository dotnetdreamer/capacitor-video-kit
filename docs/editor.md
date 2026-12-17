# Editor integration

[Documentation](README.md) / [Project overview](../README.md)

- [Editor core](#editor-core)
- [The editor as web components](#the-editor-as-web-components)
- [The editor's whole public surface](#the-editors-whole-public-surface)
- [Putting the editor on screen](#putting-the-editor-on-screen)
  - [A plain page, no framework and no build step](#a-plain-page-no-framework-and-no-build-step)
  - [React](#react)
  - [Vue](#vue)
  - [Angular](#angular)
  - [A Capacitor app, where the native engines do the rendering](#a-capacitor-app-where-the-native-engines-do-the-rendering)
  - [Native media host](#native-media-host)
  - [What is left in the application](#what-is-left-in-the-application)

## Editor core

`src/editor/` is the framework-free half of editing, what `web.ts` is to the plugins. An editor UI
in any framework builds an `EditManifest` and hands it to `toComposeSpec`:

```ts
import { reconcileManifest, toComposeSpec, cssFor, filterPreset, VideoComposer } from 'capacitor-video-kit';

// Start from a straight cut of the host's clips (or bring back a saved edit).
let manifest = reconcileManifest(saved, clipKeys, durationsByKey);

// Preview with the SAME maths the native render uses.
const { filter, tint } = cssFor(filterPreset(manifest.filterId).ops);
videoEl.style.filter = filter;

// Render.
const spec = toComposeSpec(manifest, uriByKey, { jobId, batchId });
await VideoComposer.compose(spec);
```

| Export | What it is for |
|---|---|
| `EditManifest`, `EditClip`, `EditOverlay`, `EditMusic`, `EditVoice` | The edit, in a form that survives being put down and picked up. Overlays keep their **text**, not a bitmap, so a reopened edit is still editable. |
| `reconcileManifest` | Brings a saved edit back in line with a clip list that changed meanwhile. Clips are referred to by the host's own keys - the core never needs to know the host's clip shape. |
| `toComposeSpec` | The one translation from an edit to a render. Rasterises text at output scale, computes the bitrate, writes the host's size ceiling when there is one. |
| `FILTER_PRESETS`, `cssFor`, `filterPreset` | CSS Filter Effects maths shared by the live preview and the native colour matrix. |
| `videoBitrateFor`, `totalDurationMs`, `isUntouched` | Output policy: the bitrate a frame of this size needs to look like its source, however big that makes the file; skip the encode for one untouched clip. |
| `rasteriseText`, `rasteriseArrow` | Canvas → PNG at output pixel scale, the caller's half of the overlay contract. |

### Layers that follow something in the footage

A text, a sticker or a photo can be pinned to something that moves in a clip, and moves with it: the
editor's Track tool. The layer carries an `OverlayTrack` (`EditOverlay.track`, manifest version 20): the
thing's path in the footage's own terms - source milliseconds and fractions of the oriented source -
and where the layer sits against it. Because the path belongs to the footage, a trim, a cut, a speed
change, a crop, a layout or a zoom moves the layer with the thing rather than off it.

Tracking runs in the page, not in a native engine: `ObjectTracker` is median flow (pyramidal
Lucas-Kanade forward and back, the medians of the points that agree, a template search that finds the
thing again after it was hidden), fed every frame of the clip's preview copy through WebCodecs, or a
stepped `<video>` where WebCodecs cannot decode the file. Nothing is added to the wire either:
`toComposeSpec` lowers a track into the layer's `ComposeOverlayMotion` keys, merged with its animation
(`compileLayerMotion`), so Android, iOS and the web render a tracked layer with arithmetic they already
have, and the preview reads the very same keys. A track and an animation together are held to the
wire's `MAX_OVERLAY_MOTION_KEYS`: a track key with an animation key beside it is left out only where the
line through the keys either side still draws it (a tenth of a pixel), so a track that starts, stops or
jumps keeps its corners, and one at the very instant of an animation key always goes, that key reading
the track there exactly; where the two still do not fit, the track is read at half the rate, and half
again, until they do. Last of all, under an animation keyed to the cap on its own, the track is read only
at the animation's keys, which leaves the animation's own count.

A path mended from a frame where it slipped ("Track from here") keeps a seam there
(`OverlayTrack.seams`): the part before it is smoothed with what followed it BEFORE the mend, never with
the later run, so a mend moves nothing before it at any smoothing. A run that is stopped, or whose
sheet is shut under it - which Next does - puts what it had found on the layer there and then, so a
post exported in the same moment has it; one stopped or shut while the clip is still being measured,
before it has read a frame, starts nothing at all. The footage is followed through a transition's tail,
where the outgoing clip plays on under the next one, not held where its own slot ends.

A layer that grows with the thing can be drawn past the sizes a customer can pick (`MIN_SCALE` to
`MAX_SCALE`), which its own `scale` is held to. Moving it, mending its path or tracking it again there
keeps its size: its `scale` takes the nearest size that can be picked, and the pin's `grow` the rest. A
pinch on it starts from the size it is drawn at, without a jump.

On the Track sheet the frame is the box's. A finger on the box moves it, or sizes it by a corner; one off
it puts the box under it once it lifts or moves - not as it lands, because a second finger joining it
makes the two a pinch, which sizes the box where it is.

**A face is followed as a face.** Where the page has a face finder (`EditorMediaHost.faceFinder`, see
[Finding faces in the page](media.md#finding-faces-in-the-page)) a run whose box is on a face follows
the face rather than the pixels in the box: the finder says where the face is in every frame it can
read one - its middle, its size and the tilt of its eyes - and `ObjectTracker` only carries it through
the frames the finder cannot read, turned away or half covered (`face-follow.ts`). Nobody has to ask
for that; the run's first frame decides it, so the Track tool and a fix of a track get it, and a box on
anything else, and every box where there is no finder, is followed as it always was. Where two faces
are in a box, it is the one whose middle is nearer the box's, not the one the finder is surer of.

A face that was PICKED does ask (`TrackRunRequest.faceOnly`): a sticker let go on a face, and a box put
round a face by a tap on the Track sheet for as long as it is left where the tap put it, on the picture
it was put on. That run is handed the face's own box in its footage, how the face looked there and where
its eyes were (`TrackFaceSource`), and follows that face or nothing. Two things have to hold on the
frame it starts from:

- The frame, cut at the box by the same eyes, is all but the picture the face was picked on: 0.9 alike.
  It is the same frame read at the run's own size, and over 503 faces of two films it measured 0.996 at
  the least; another face on the same frame read 0.52 at the most, and the same cut five seconds on 0.41
  at the most nineteen times in twenty. A run that is not on the frame the face was picked on stops here.
- A face the finder is sure of sits there: its middle within 0.15 of the box's width of the box's, and
  its size within a quarter of the box's. The same 503 faces came back within 0.09 and between 0.90 and
  1.09. Of two that do, the nearer.

It never follows the box as a box, and never somebody else whose face overlaps the one that was picked,
however sure the finder is of them. Faces that do not qualify are not in the running at all, so one that
is nearer, bigger or surer cannot cost the run the face that fits.

And it runs in the face's OWN video, which the face names, not in whatever video is under the middle of
its box when the run starts. Those can differ: a small video lying over the face's nose with the rest of
the face showing round it, or a video over the face that has become most of what shows there since the
face was lit. Sent to that one, the run followed whatever it had in the same place as the face that was
picked - or nothing, with the face there on screen.

A box drawn or moved by hand is a box like any other: a face in it is followed as a face where one
qualifies - its middle in the box, its size a good part of the box's, the nearest the box's middle first -
and otherwise the box is. And the answer to a tap that lands after the picture under it has changed - the
frame was slow to read, and the customer had moved on - is dropped: the box stays the plain one the tap
put down, and is nobody's face's.

A finder finds faces, not people, and footage cuts: the next shot can put somebody else's face where
this one was. So a face is only ever taken for the same one by how it looks: a small grey patch of it,
its eyes at fixed places, compared with patches at least a third of a second old. Found where it was -
under the tracker's box, or in the same place in a picture that has not changed - it has to be 0.6
alike (`SAME_FACE`). Anywhere else, across a cut above all, it has to be 0.7 alike (`FOUND_AGAIN`), a
face the finder is sure of, and there within a quarter of a second of the cut (`AFTER_CHANGE_MS`). That
is counted from the FIRST change since the finder last saw the face: a second cut before the face is
found does not start the wait again. A cut, a dissolve or a whip of the camera is told from a coarse
grid of the frame's brightness.

That is a deliberately narrow door. Measured over two films, one person either side of a jump cut in
one take reads 0.77 and up and two different people 0.53 at the most - but the same person in ANOTHER
shot reads anywhere from 0.47 to 0.78, less like themselves than a stranger can be. So a jump cut in
one take is followed across, and any other cut ends the path: following somebody into the next shot is
another sticker let go on them there. A sticker that stops is a small fault, one that hops onto a
stranger is not.

A SLOW cross-fade is the one change of picture that looking like "a moment ago" cannot catch. Over a
second or more each frame looks like the one a third of a second before it all the way from one
person's face into another's in the same place - a slideshow between two portraits - and the tracker
follows the pixels across. So two things are watched for arriving that way, every cell of a grid moving
along one straight line, which is what a fade does and a camera or a head moving does not:

- **The whole picture** (`SceneWatch`, `'fade'`), a 16 by 16 grid of the frame, over one, two and three
  seconds.
- **The face itself**, an 8 by 8 grid of the box the tracker holds the face in, riding with that box and
  turning with it, over half a second and one, two and three seconds. Two pictures can be alike
  everywhere but in whose face it is - the same room, the same chair - and the whole picture's grid then
  hardly moves; and two shots that both move bend the whole picture's line while the two faces stay one
  on the other. Held still by the tracker, a face fading into another is a straight line whatever the
  rest of the picture does.

While either says so, a face is only taken up when it is 0.7 alike to the FIRST look of the run,
whatever it has looked like on the way. One that is not has everything since it last was taken back on
the frame the fade is first seen - so a run that is stopped, or footage that ends, after that keeps none
of it - and is gone a quarter of a second on unless it is plainly itself again. What is taken back that
way is lost outright, the frames the tracker alone had answered for with the rest. A title fading in
over a shot, or a shot coming up out of white, reads as a fade too, and costs a face that still looks
like itself nothing.

The face's box is read in a box that is started again whenever the tracker has slid off the face, and
each start is half a second of not reading it. So once the face itself has been seen fading, the rule
stands for three seconds past the last frame it was - as long as a fade is read over - and from a frame
the face is not found on in that time until it is found again, plainly itself: nobody is taken for the
face meanwhile, and the tracker's word alone is good for nothing.

Measured, with the real finder and the real tracker, on fades made between two different real faces
put in the same place:

- **Whole pictures fading**, half a second to four seconds: each path ended 31 to 47% of the way across.
- **Only the face changing**, the rest of the picture the same, half a second to ten seconds, on six
  pairs of faces: each ended 32 to 53% of the way across. Before this watch five of the six pairs ended
  on the second person at every length of a second and more; the sixth, a face a third of the frame
  across, moved the whole picture's grid enough to be told by that.
- **Two playing shots, the two faces kept one on the other** while everything else moved, half a second
  to two seconds: each ended 39 to 55% of the way across, with no sighting taken past 53%. Before, two
  of the one-second ones ended on the second person. With the faces left to drift apart as two shots
  do, 43 to 62%.

And over 126 real face paths from twelve clips - a hand-held family film, eleven edited ones - `'fade'`
was said on five paths, all of them at a real fade (a clip fading in, the film fading out), the same
five as before: off those, of 5,822 stretches the face's box was read over, the two halves had moved it
far enough to compare on 226, and the straightest of those read 0.74 against the 0.9 a fade has to.

What is NOT caught:

- A fade of one face into another over fifteen seconds with nothing else changing: one of two pairs
  ended on the second person (ten seconds did not, on either). Each half of the longest stretch read has
  to move the face's box six grey levels.
- A fade that the footage ends on before it has been told for one. The face's box tells a fade of a
  second or more by its half way; a half-second one three quarters of the way through.
- A face the tracker holds nothing of: its box is what the face is read in. Over the same real paths
  that was 4 of 5,468 frames a face was followed on.
- One face turned into another by anything that is not a fade - a morph that moves its features across.

The tracker never says whose face it is. It carries the face through the frames the finder cannot
read, and its word alone is kept only on a frame where what is under its box still looks like the face
- 0.6 alike to the same looks the finder's own sightings are held to - and for 0.3 s past the finder's
own last sighting at most (`CARRY_MS`). A box follows pixels across a cut the picture's watch did not
see, or into a dissolve, as readily as it follows a face: the first frame its box shows something else
is where its word ends, and it is not good again until the finder has seen the face. The frame between
two of the finder's looks, which the tracker answers, is held to the same: where its box shows something
else the finder is asked on that frame too. So a face going out with its shot stays under its sticker
for as long as it is most of what is there, and no longer. Beyond that the tracker's word stands only
once the finder has seen the face again where the tracker brought it. Unseen by the finder for a second
and a half (`GONE_MS`), the face is gone and the run ends there, whatever the tracker still holds. So a
face track's path is the part the face was on screen for, from the first frame it was seen on to the
last, and either side of those the frames the tracker's box still showed it on, 0.3 s of them at most
(`TrackRunResult.kind` is `'face'`).

Measured over the same 126 real paths, with the follower from before this rule and the one after it
fed the very same frames, turn and turn about: 107 start, end and say the same and have as many
sightings; 16 end 33 to 300 ms sooner, on the frames a cut, a wipe or a dissolve had put something else
under the box; and three have one sighting more or fewer, two of those inside the film's own fade-out.
The finder's sightings are the same 2,675 in all, and all the paths together are 1.3% shorter. One of
the 16 is in the family film: its child's shot ends in a wipe that opens the next shot through the
middle of the face, and the sticker now ends two frames sooner there, on the last frame its box showed
the first face.

WHERE the face is put was compared as well, on the 5,295 frames both followers keep. On 5,185 it is the
same to the last digit - middle, size, scale and tilt - and 119 of the 126 paths are that on every
frame both keep, which says nothing of the frames only one of them keeps. Of the 107 that start, end
and say the same, 104 are among the 119. The other 110 frames are in five paths, three of them in the
film's fade-out. Where the rule has
the finder asked on a frame the tracker used to answer, its looks fall on the other frame of each pair
from there on, so each follower reads from the finder what the other one carries: the two are then
never more than 0.07 of the face's width apart, 5.7% in size and 4.9 degrees in tilt. One of the 107 is
such a path, on 48 of its 110 frames. Two more of the 107 differ only in a frame or two where the
tracker's word is no longer taken, with the face in the same place on them.

None of those waits is run past. Each is counted from the finder's own sighting - the frame between two
of its looks, which the tracker answers, counts for none of them - and on the first frame after one is
over the face is gone without being looked for, so a face that turns up one frame late is not taken up.
What that leaves a path able to cross with the face not seen in it is 0.25 s of frames after a cut,
whatever is in them, and 1.5 s inside a shot: a sticker glides through those at the face's own speed.

A run that only glimpsed the face - the finder saw it for an instant - says so
(`TrackRunResult.glimpse`) and puts nothing on the post: the editor says `Face not followed. Try another
frame` and leaves the layer where it was let go. So does the run of a sticker let go on a face that
then does not find the face on the frame it starts from, or has no finder by then: it is not followed
as a box instead, which would pin the sticker to a patch of picture for as long as the sticker lasts.

A new layer starts on the whole millisecond at or before the playhead, never the nearest one. A
playhead resting where playback stopped is rarely on a whole millisecond, and a layer given the nearest
one could start a fraction after it: added at 1252.946 ms it started at 1253, so it was not drawn on
the frame it was added on and a press there took the video under it instead - about half the time
after any pause, and with it any chance of putting the layer on a face.

A paused seek is not over until its frame is out. Once a track lands the result plays back once and
the preview goes back to the frame the box was drawn on, and on WebKit that last step could leave the
picture behind: the playhead said 00:00, the sticker and the track's box were drawn where the face is at
00:00, and the picture under them was the last frame played - for a sticker cut to the stretch its face
is on, the next shot. It was found in the packaged app on an iPhone simulator, and it is the element's
doing: it reads the new time and says `seeked`, and goes on showing the frame it was paused on, to the
screen and to whatever draws from it. Drawing again does not help, nor does reading its clock.

What tells is the element's frame callback, which says a frame is out and WHICH moment of the footage
it is. So the preview's slot for a video (`ClipMedia`) asks for it with every seek it makes, and holds
the seek unfinished until a frame of that place has come - not any frame: in the app, the one that came
15 ms after the seek back to the start was the frame two and a half seconds in, the last one played,
still on its way out. Where the right frame comes only after `seeked`, whoever drew on `seeked` is told
to draw again. Where it has not come a quarter of a second after the seek landed, the element is taken a
frame off and back, three times at the most: what a scrub does, and what put the picture right by hand.
Writing the same time again is not enough. Only a slot the preview is drawing from is treated so: a
layer made ready ahead of its window is left on its opening frame. A slot is one the preview draws from
once it has been drawn since the seek was made, however long ago that was. A paused preview draws once
as a seek lands and not again while nothing changes, and a page that is kept busy runs its timers late:
held to how LATELY it had been drawn, a wait that ran three quarters of a second late found a slot
nobody had drawn from lately, put the asking off until the next draw, and no draw came.

The way off and back is the slot's own business, and two rules keep it so. While the element is a frame
off, the slot says it is where it was sent. The player asks where an element is before it sends it
anywhere, and sends it nowhere it already is: told the frame off, it took a scrub to that very place for
done, and the way back then put the element, and the picture, where the older seek had sent it, under a
playhead that had moved on. So anything that sends the element anywhere meanwhile calls the way back off
and is obeyed, and playing puts it back first. And once it is back, the frame it was taken off to is not
taken for the frame owed. That frame can still be on its way out, and it is the neighbour of the one
owed.

Which frame is the frame of a moment is told by where the frame BEGAN, since a frame that is on at a
moment began at or before it. No frame that began after the moment asked for is taken, by however
little: not the one the element was taken off to, not the one it was showing a moment ago. A frame used
to be allowed to be 20 ms early, and at the very start any was taken; 16 ms into footage of 30 frames a
second, that took the frame that begins at 33 ms for the one that begins at nought. Chromium says of
every paused seek the moment its frame began (1200 ms for a seek to 1233, nought for a seek to 16, in
all ten clips tried), and so does Safari on the iOS 26.5 simulator in the four tried, so only the
rounding of a clock is given up. The one frame that begins after the
moment asked for and is still its frame is the first the footage has, asked for from before it. It is
known by beginning WHERE the footage begins, and the element is taken at its word for where that is
only at the start of the file: what it says is where the first stretch it has loaded begins, and that
is the footage's own beginning only where it is within 0.15 s of nought. A stretch loaded from further
in - a seek into the middle, the start let go of - has frames before it all the same. Taken for the
beginning wherever it lay just past the moment asked for, it let through any frame that began between
the two: the neighbour of the frame owed, at 1233 ms with the stretch beginning at 1250, and at 16 ms
with it beginning at 50. What that leaves is an element that says its footage begins, within 0.15 s of
nought, exactly where a frame that is not its first begins: nothing an element says tells that from
footage that does begin there. Taken BACK a frame, as at the end of the footage, only a frame that
began after the place it was taken to is the one owed.

A seek made further on while the frame of the seek before it is still owed does not take that frame
for its own. It can come out late, after the newer seek, and it began by the earlier place, so by the
newer one too. It is the frame of the newer place only where no other frame begins in between, which
nothing says; so it is not taken on the first asking, and the frame that is the newer place's, or the
way off and back, answers instead. That holds for every earlier seek whose frame has not come, not the
last alone. Sent to one second, back to half a second and on to a little past one, with no frame out
all the while, the late frame is the first place's: it began after the place before this one, which
was all that used to be remembered, and inside what a frame of the newest place is held to. So every
such place is carried along, through the way off and back as well, until a frame is taken for the one
owed or the wait is given up.

What is still let through: a frame that began up to 0.15 s BEFORE the moment asked for is taken for the
frame of that moment, since slow footage has frames that long. So a seek to a moment less than that
after the frame the element was last SHOWING - one it has already said it showed - can be answered by
that frame again. It has not been seen to be. A paused element sent forward thirty times a frame at a
time, and thirty times a third of a frame at a time, said the new frame every time there was one, 40 of
40 in Chrome and 40 of 40 in Safari on the iOS 26.5 simulator. Sent to a moment inside the frame it was
showing, Chrome said that frame again, 20 of 20, which is the right answer and what the allowance is
for; Safari said nothing, 20 of 20, which the wait above takes for a frame that has not come, and the
element is taken off and back. Holding a frame that was already shown to be no answer would have Chrome
do the same on every such step.

Measured on the iOS 26.5 simulator. In the packaged app, driven by touch, the screen was photographed as
each play-back left it. Before any of this it was on the frame last played, in the one run made. With
the element taken off and back but a callback of ANY frame taken for the answer, it was still on that
frame in four runs of nine. With only a frame of that place taken, it was on the frame gone back to in
eight runs of eight, and a day later, with the rules above added, in five runs of six: in the sixth it
was on the frame last played again, on a machine a test run was keeping busy. That is the wait run late
and the asking put off, which the rule about a slot drawn since its seek is for. Made to run a second
and a half late on purpose, the wait put the asking off in sixteen landings of sixteen. With the rule,
the element was taken off and back in six of sixteen, the ten others having said their frame, and all
sixteen ended on the frame gone back to. As it is now, six touch-driven runs of six ended on it. Before
that last rule, with the wait on time, so did forty play-backs of forty and thirty landings of thirty
in builds that play back, and follow and land, over and over by themselves, the element taken off and
back in 23 and 13 of them.

The frame callback not coming does not by itself mean the picture is wrong. With the asking put off, the
callback never said the frame gone back to in eight landings of sixteen, and the picture was that frame
in all sixteen. The step off and back is then made for nothing, a frame's worth of seeking. It is what
puts the picture right the time it is not.

In Safari on the same simulator, with the editor's own player, a seek back to the start half a second
after a pause was left on the wrong frame three times in three before any of this. As it is now it
ended on the frame gone back to ten times in ten, and a seek to 16 ms ten times in ten, the element
taken off and back in two and three of them. Of twenty-four scrubs made to where the element would be
taken off to, eight came while it was off: all eight ended with the element and the playhead at the
newer place and the frame that begins at 33 ms the one said last, in four by itself and in four once
the element had been taken off and back. Before the rule about a frame still owed, one such scrub in
four was answered by the frame of nought.

**A sticker or a photo let go on a face follows it.** While one is dragged over the picture the faces
on the frame light up as things to drop on, as the tracks' things do, each a moment after the drag
starts (a frame is read and searched - one look of the finder with each frame the screen draws, so the
drag keeps its own - and the search kept for the next drag on that frame). Let go
with its middle on one, the layer is followed from there without another tap: the Track sheet opens
with the run already going, and the layer lands pinned where the finger left it, growing and tilting
with the face, and cut to the stretch the face is there for - past it the layer would sit over the
next shot. A layer whose tracking was taken off by hand is not offered a face again. The move and the
follow are two steps to undo, and Undo or Redo while the run is still going calls the run off, so
nothing lands behind the step that was taken back. The lit faces belong to the picture they were found
on (`EditorStore.trackPicture`: each video on screen, the frame of it showing, where it is drawn and how
much of it shows, and the transition two clips are on screen in at once where there is one).
The moment the playhead is anywhere else there are none - and none where it has stayed put and an edit
or an undo has put another frame under it, a clip moved or sped up or cropped, a video layer made
transparent, fainter or brought back, a transition put on - until that picture has been searched.

Only the one under the finger glows. Things on offer, faces and tracks' things alike, are drawn at half
strength with no glow, and the one the layer is over is drawn whole, with its glow and what letting go
there does. A glow drawn faint is not faint on an iPhone: WebKit draws a shape that casts a canvas
shadow at full strength whatever the canvas's `globalAlpha` says. Measured at the middle of a box drawn
at half strength with its glow: 255 of 255 in Safari on the iOS 18.5 simulator and in desktop WebKit,
the same as a box drawn whole, and 152 in Chromium. With no glow it is 128 in all three. So on an iPhone
every thing on offer was as bright as the one under the finger. The kit's browser tests run in Chromium
only, where the old drawing passed, so one of them now holds the strength itself (118 to 138), which
the glow fails there as well (151).

Every number in that picture is the number itself, and none is rounded: two pictures that differ by
however little are two pictures. A layer at 49.98% has the clip under it as most of what shows and at
50.02% is most of it itself; with the opacity kept to a tenth of a percent those were one picture, and a
face of the clip lit on the first was still lit on the second.

What that picture is does not depend on the video's SHAPE being known. A phone's WebView reports a
video's shape only once it has a frame of it to show, which can be after a sticker has been picked up.
While the shape was part of the picture, learning it read as another picture: the faces a look had just
found were thrown away, and nothing looked again. That was found on iOS, where no face lit at all on
the first drag; where each video is drawn is now read off a square standing in for it.

What the shape DOES decide is which of two videos a point is on, and that is never kept from before it
was known. A look keeps every face it finds, in every video it searched, and which of them show
(`EditorStore.trackFaces`) is worked out each time it is read: a face's own video is most of what shows
at its middle, is not one of two clips in a transition, and no track follows the face already. So a
face under the bar beside a video fitted whole in a wider rectangle is lit the moment that video's
shape is known, without another look; sifted once as the look landed, it stayed dark until the next.

A video's shape is also taken from its own file wherever the file is opened - by a look, by a fit, by a
run measuring it - and kept where no element has said yet, so a look knows the shape of every video it
searched by the time its faces land. Until either has said, a video's rectangle stands in for its
picture, where the rectangle is DRAWN at that instant: turned, moved by a layout, under the camera. That
covers no less than the picture does, so no video over a point is missed; it can only be taken to cover
a bar it does not. A run that picked its video that way measures it first, and where the box or the
corners turn out to be on a bar, it starts again on the video that shows there (a box's run and a flat
surface's both). A PICTURE on the timeline is never opened as footage, so its shape is only its
element's to say, and it is taken to cover its whole rectangle until then.

A look at one point does the same: a sticker let go before any face was lit, which is looked for at the
sticker itself, and a tap on the Track sheet's frame. The video it opens is measured by being opened,
and where the point turns out not to be on that video's picture, the look starts over in the video that
is there, before a frame of the first is read (`EditorStore.pickedStill`). And a point is taken into a
video's footage only where the video draws it (`LayerMap.toSource`). Taken there regardless, a point on
the bar beside a cropped video landed on the part of its footage the crop takes away: a sticker let go
at once on the face showing in that bar followed a face in the cropped video that nobody could see, and
a tap there put the Track sheet's box round it.

**Which video is the picture at a point is asked once everything drawn over it is measured, and again
after every wait.** The answer is only as good as what is known of the shapes of ALL that is drawn over
the point. With a video at 45% over a second layer at 40% over the clip, the video is most of what
shows (45% against 22% and 33%) for as long as the second layer is taken to fill its rectangle, and the
clip is (55% against 45%) once that layer turns out not to reach the point. So whoever is about to act
on the answer - a look at one point, a box's run, a flat surface's - first has every video and picture
over the point measured that has not said what shape it is (`EditorStore.measureOver`): a video by its
file, a picture by the page's own image decoder. A look of the whole frame measures the pictures on
screen before its faces land, for the same reason; the videos it has opened already. And the answer is
asked again after anything that was waited for, since one that could not be measured can still say its
shape at any moment: after a frame has been read as well as before it, and by a run once more before it
keeps anything. A look that had asked before its frame was read, and not after, saved its track on the
video on top when the layer under it said its shape during the read. A run that finds itself on a video
that is no longer the picture keeps nothing: a box is followed again in the video that is, and a face
that was picked is followed as that face or not at all, and the customer is told.

**A run is asked about the frame it started on, wherever the playhead has got to.** It is held to the
point it was started on - the middle of its box, and for a face where the face was found - on that
frame, to the end: the post as it was and the videos that were to be seen on it are kept with the run
(`PictureFrame`), and the question is put to them. The question used to read the layers under the
playhead, so it was only asked while the playhead stood where the run began. A run the customer had
moved along the post from, or moved a sticker during, was asked nothing, and kept its track on a video
that had said meanwhile that it was not the picture under the box; asked of the layers under the
playhead instead, it would have been asked about another picture. Once the post has moved on nothing is
followed again from there, since the box is on another picture by then: nothing is kept, and the
customer is told "Not tracked. Try again". A run that was stopped keeps nothing either, and says
nothing.

**Nothing is kept on an answer that can still change.** Something that would not be measured can say
its shape after a run has landed, when there is nobody left to ask again: a track saved on the video on
top stayed there when the layer under it said, later, that it never reached the box. What is not known
of a layer that has not said its shape is one thing, whether it reaches the point, since its rectangle
stands in for it and covers no less than its picture will. It does whatever its shape where it is
fitted to FILL its rectangle, and near the middle of a rectangle it is fitted inside (asked of a
picture a fiftieth as wide as it is high, and of one fifty times as wide: one that draws at the point
at both draws there at every shape between). Any other may or may not, and the answer is settled only
if it is the same video either way, for every such layer (`EditorStore.unsettled`). Where it is not, a
run keeps nothing and says "Not tracked. Try again", a sticker let go follows no face, and no face is
lit there; the next press, once the layer has said its shape, follows in the video that is the picture.
A layer that shows too little to be the picture either way holds nothing up. A track that is mended
hands over the shape it was made with, so a clip nothing has measured since the post was opened is not
taken for a layer of unknown shape. A picture that will not be measured is still pinned to with the
frame's own shape standing in for it, but only where it reaches the box whatever its shape.

Only video that can be seen is searched, and the picture at a point is the video that is MOST of what
shows there. A layer at no opacity at all draws nothing: its faces are not offered, and it hides none of
the faces under it from a sticker or from the Track sheet's box. Any other shows as much as it is drawn
at, times what the layers over it let through: a layer at 40% over the post's own clip is two fifths of
the picture and the clip under it three fifths, so the clip is the picture there - its faces are the
ones lit, a sticker let go on one follows the clip, and the Track sheet's box goes on the clip. At 60%
it is the layer. Of two that show alike, the one in front.

Which video a face is in is asked at the face's MIDDLE, and a face is offered at the size it is on
screen, however small. So a small video lying over the middle of a face hides that face from a dragged
layer while most of it still shows, and the small video's own faces are the ones offered there. Tried
with a video 0.05 of the frame wide over the middle of a face 0.15 wide: the face lit there was the
small video's own, 0.009 of the frame across, and a sticker let go on it followed that face, in the
small video. The face under it is still followed from the Track sheet: a tap on the part of it that
shows fits the box to it, and Track follows it in its own video.

While two of the post's clips are on screen at once in a TRANSITION, neither is the picture: each is
mixed with the other, and moved, wiped or blurred as the transition has it, so a face found in either
clip's footage is not a face on the frame. No face is lit there, a tap on the Track sheet's frame there
is on nobody's face, and a box drawn there by hand is followed as the box it is - on the clip coming in,
as a box put there always was - and never as a face its footage happens to have under it.

**Track pressed while a tap is still being fitted waits for that fit, and for nothing else.** A tap on
the Track sheet's frame puts a box a thumb wide down at once and fits it a moment later, and Track
pressed in that moment is held so the run follows the fitted box. It is held on the box and the picture
it was pressed on. Whatever happens to either meanwhile wins over it, as it wins over the fit: the
playhead moved, an edit or an undo putting another picture under it, the box dragged or put down again
by another tap, the sheet shut. The press then starts nothing, and the box is still there to press Track
on. Picked up again where the wait ended, it followed whatever the box happened to be over on the
picture the customer had moved to - a face of a clip Track was never pressed on. A fit that is still
not in after 1.2 s (`FIT_WAIT_MS`) is not waited for: the run starts on the box the tap put down. And a
fit that was dropped because the box was drawn by hand under it leaves nothing for a later press to wait
on, which it used to for the whole 1.2 s.

The same goes for what a track follows. A face counts as followed already only by a track whose own
footage on screen at that instant is the very clip the face is in: not one on another video in the same
place, and not one on the same video used a second time as a layer. And a track's thing is lit for a
layer to be let go on only where it can be seen (`EditorStore.trackThingSeen`) - its own footage most
of what shows under it, and not one of two clips in a transition - so it cannot take the drop from a
face that is there to be seen. It is still a track of the post, and the Track sheet still pins to it.

| Export | What it is for |
|---|---|
| `ObjectTracker` | Follows a box through luma frames, in either direction; reports a frame it lost the thing in. |
| `FaceFollower`, `faceAt`, `facesIn` | Follows one face through luma frames with a `FaceFinder` handed in; the face at a point of a frame; every face in one. |
| `compileLayerMotion`, `trackedPoseAt`, `trackedThingAt` | A tracked layer's motion keys, where it is drawn at an instant, and where its thing is. |
| `repinOverlay`, `untrackOverlay`, `withTrackRun` | The edits: move a tracked layer and keep it following from there; take its track off where it stands; put a run's path on it, or mend a path from where it slipped. |

There is deliberately no UI in `src/editor/` itself. A host is free to build its own screen on the
contract, and the first application on this package did exactly that, in Angular, until the
components below replaced it. The contract is what both were written against, which is why replacing
one editor with the other changed no manifest and no render.

A host that wants only the editing half imports `capacitor-video-kit/editor` instead. Nothing on that
path registers a plugin or imports `@capacitor/core` at runtime, so a web build that will never run
natively carries no Capacitor code: Vite tree-shakes an import of one constant from it down to
0.11 kB. The editor's own components are its first consumer, from inside this same package: they
import `../editor` relatively, which is what folding the two repositories into one was for.

## The editor as web components

The editor screen packaged so it can be dropped into a React, Vue or Angular application without
carrying Angular, Ionic or Capacitor with it. Twenty nine custom elements, of which a host uses
exactly one: `<ve-editor>` is the screen, and the other twenty eight are what it is made of.

| Import | What it is |
|---|---|
| `capacitor-video-kit` | the native plugins, plus everything above |
| `capacitor-video-kit/ui` | the components themselves, framework free, and the store they read |
| `capacitor-video-kit/react` | React components, generated from the components |
| `capacitor-video-kit/vue` | Vue components, generated from the components |
| `capacitor-video-kit/angular` | Angular standalone components, generated from the components |

One install carries all five, and a host imports the one line it needs. The three wrappers hold no
hand written component code at all: `stencil.config.ts` writes `packages/<framework>/src/generated/`
on every build, which is why those directories are ignored by git, and `build:wrappers` compiles
each into `angular/`, `react/` or `vue/` at the root, which the exports map points at.

**The wrapper and the components have to be the same build**, and being one package is what
guarantees it. A wrapper is generated from one particular build and hard codes that build's prop and
event names as strings, so a wrapper compiled against different components passes props that do not
exist and misses ones that do, with no error anywhere. A second copy of the components is worse
still: it registers the same custom element names against a registry that allows each exactly once.

That used to be an exact peer dependency between four separate packages - what `@ionic/react`,
`@ionic/vue` and `@ionic/angular` do with `@ionic/core` - and it was the rule nobody could satisfy
here, because none of these is on a registry: the peer edge sent npm to look the core package up
whenever its tarball was not installed first, and every such install ended in
`404 Not Found` against `registry.npmjs.org`.

There is nothing to version-match now, so nothing to get wrong. The frameworks themselves are
**optional peers** of this package: an application with only Angular in its tree is warned about
neither React nor Vue, and bundles neither, because nothing here imports a framework the host has
not asked for by writing its subpath.

## The editor's whole public surface

One element, four properties, two events.

```html
<ve-editor></ve-editor>
```

| Property | Type | Default | What it is |
|---|---|---|---|
| `sources` | `readonly EditorSource[]` | required | What the customer is editing. The editor hands these same objects back and never reads a field it did not put there, so a host can carry its own on them. |
| `manifest` | `EditManifest` | a straight cut of `sources` | A previous edit of these same sources, when the customer is stepping back into one. |
| `maxSources` | `number` | `100` | When Add stops offering itself. |
| `host` | `VideoEditorHost` | the browser defaults | The door to the device: pickers, the encoder, the keyboard, the back button. Absent is a real editor, not a degraded one. |

| Event | Detail | When |
|---|---|---|
| `veDone` | `VideoEditorResult` | The customer tapped Next and the render, if there was one, finished. After a render it comes once the export screen has played its ending, a tick held for a second and a half. |
| `veCancel` | `EditorCancelReason`, `'back'` or `'exit'` | They left without a video. Two reasons because a host's own navigation has to tell a back press from a discard. Back on an edit with changes asks first: "Discard edits?", or "Save and exit?" on a host that keeps drafts and says so with `editing.savesDrafts` ([The edits the host settles](editor-customization.md#the-edits-the-host-settles)). |

```ts
interface VideoEditorResult {
  /** The originals, in the order the customer left them and without the ones they removed. */
  sources: EditorSource[];
  manifest: EditManifest;
  /** Absent when there was nothing to render. A single untouched clip is not re-encoded. */
  stitched?: EditorSource;
  /**
   * Where the export screen's ticked disc was as it handed over, in viewport pixels, with its
   * colour: for a host whose next screen grows the video out of the disc rather than cutting to it.
   * Only after a render whose screen played its ending.
   */
  handOver?: { x: number; y: number; radius: number; colour: string };
}
```

While a render runs, the export screen plays the post in its ring, from the top and round again,
with nothing heard: it is the editor's own preview, so a host's render shares the device with one
playing preview. The editor seen through the screen stays exactly as it was left, and the playhead is
back where it was when the screen goes. A customer who has asked for less motion gets a still instead.

All four properties are objects or numbers, so they are set as **DOM properties, not attributes**.
Every framework wrapper here does that for you; a plain page writes `element.sources = [...]`.

**That is the whole contract.** There is no imperative API, no `open()` that resolves with a result,
no service to construct. The editor is an element: a host puts it on screen however it puts anything
on screen, and takes it off when one of the two events arrives. What that buys is that the editor
has no opinion at all about navigation, and navigation is the part every application does
differently. An Ionic host opens it in an `ion-modal`, a React web application might route to it, and
neither has to be talked out of it.

The things a video editor needs that an element cannot do for itself are all in `host`, and the
split is the same one every time: **the editor owns the edit, the application owns the device.** The
manifest, the undo stack, every gesture, every sheet and every pixel are the package. Files,
encoding, the upload afterwards and anything that reaches Capacitor are the application, because
they are what differs between a native app and a web page, and a UI package that guessed at them
would be wrong wherever it guessed.

## Putting the editor on screen

Four steps, and only the third one changes between frameworks.

1. `setEditorAssetPath('/video-editor/')`, with a copy of the package's assets served there.
2. `installEditorFonts()`, at startup, where a failure is loud.
3. Define the tag, which is what a wrapper does for you and what a plain page does in one call.
4. Set `sources` and listen for `veDone`.

See [assets and fonts](editor-customization.md#two-things-a-host-has-to-call) for steps 1 and 2.

### A plain page, no framework and no build step

`examples/plain-web/` is this, checked in and runnable:

```sh
npm run build:package    # once, so dist/ exists
npm run example
```

It prints `http://localhost:5173`, and that page is the editor, on two of MDN's example videos, with
no application around it. Without the build first it says so and stops, naming the file it wanted:

```
/path/to/capacitor-video-kit/dist/components/ve-editor.js is not there.
Run "npm run build:package" in /path/to/capacitor-video-kit first.
```

`serve.mjs` is a static server with no dependencies: it serves the example directory, `node_modules/`
so that a bare specifier in the import map resolves to real files the way a bundler would resolve
it, and the package's `dist/components/assets` at `/video-editor/assets/`.

The page itself is three files. The import map, because there is no bundler to resolve a bare
specifier:

```html
<script type="importmap">
  {
    "imports": {
      "capacitor-video-kit/": "/node_modules/capacitor-video-kit/",
      "@preact/signals-core": "/node_modules/@preact/signals-core/dist/signals-core.mjs"
    }
  }
</script>
<script type="module" src="./example.js"></script>
```

and then the whole integration, which is `example.js` with its comments taken out:

```js
import { defineCustomElement as defineVideoEditor } from 'capacitor-video-kit/dist/components/ve-editor.js';
import { installEditorFonts, setEditorAssetPath } from 'capacitor-video-kit/dist/components/index.js';

const SOURCES = [
  { key: 'clip-a', fileName: 'flower.mp4', playbackUrl: 'https://mdn.github.io/shared-assets/videos/flower.mp4' },
  { key: 'clip-b', fileName: 'friday.mp4', playbackUrl: 'https://mdn.github.io/shared-assets/videos/friday.mp4' },
];

setEditorAssetPath('/video-editor/');
installEditorFonts().catch((error) => report(String(error), true));

defineVideoEditor();

const editor = document.createElement('ve-editor');
editor.sources = SOURCES;
editor.maxSources = 100;
editor.addEventListener('veDone', (event) => showResult(event.detail));
editor.addEventListener('veCancel', (event) => showCancelled(event.detail));
document.getElementById('stage').replaceChildren(editor);
```

`showResult` puts the manifest on the page and takes the editor off it, because one of those two
events is the end of the screen and an editor left mounted is a video left playing.

`defineVideoEditor()` is the only registration on the page and it defines all twenty nine tags, for
the reason in [conventions](editor-customization.md#conventions-every-component-holds-to). The page prints how many it
found along the bottom, so that claim is checked rather than asserted.

There is no `host` object at all, which is the other thing this page is for. The editor then runs on
the browser defaults: the pickers are file inputs, the durations come from a throwaway `<video>`,
the filmstrip is cut with a canvas, and Next hands the manifest back unrendered, because the editor
is handed no `render` host and does not go looking for one. A page that wants the browser to encode
gives it one, exactly as a Capacitor app does - see [Web](platforms.md#web).

Both imports come out of `dist/components` on purpose. `capacitor-video-kit/ui` is the same code
compiled a second time for bundlers, so a page that took the element from one and
`setEditorAssetPath` from the other would download the editor twice. An import map also has no
exports map to read, so it can only name real files: `capacitor-video-kit/ui` is not a path that exists
on disk, while `dist/components/index.js` is.

The alternative to naming the element's own file is the lazy loader, which registers every tag at
once and fetches each component's code only when that tag turns up in the page:

```html
<script type="importmap">
  { "imports": { "@preact/signals-core": "/node_modules/@preact/signals-core/dist/signals-core.mjs" } }
</script>
<script type="module">
  import { defineCustomElements } from '/node_modules/capacitor-video-kit/loader/index.mjs';
  import { installEditorFonts, setEditorAssetPath } from '/node_modules/capacitor-video-kit/dist/capacitor-video-kit/index.esm.js';

  setEditorAssetPath('/video-editor/');
  defineCustomElements();
  void installEditorFonts();
</script>
```

The import map does not go away, because the lazy build imports the signals library by name too, and
nothing in this package can resolve a bare specifier for a browser. The second import is that same
lazy bundle's own entry rather than `dist/components/index.js`, so the page still holds one copy of
the editor and not two. A host with a bundler writes `from 'capacitor-video-kit/loader'` and
`from 'capacitor-video-kit/ui'` and never sees either path.

### React

```sh
npm install ../capacitor-video-kit/capacitor-video-kit-1.3.0.tgz
```

Once, wherever the application starts:

```ts
import { installEditorFonts, setEditorAssetPath } from 'capacitor-video-kit/ui';

setEditorAssetPath('/video-editor/');
void installEditorFonts();
```

Then the editor is a component:

```tsx
import { VeEditor } from 'capacitor-video-kit/react';
import type { EditorSource, VideoEditorResult } from 'capacitor-video-kit/ui';

const SOURCES: EditorSource[] = [
  { key: 'clip-a', fileName: 'flower.mp4', playbackUrl: '/media/flower.mp4' },
];

export function EditorScreen({ onDone }: { onDone: (result: VideoEditorResult) => void }) {
  return (
    <VeEditor
      sources={SOURCES}
      maxSources={100}
      onVeDone={(event) => onDone(event.detail)}
      onVeCancel={() => history.back()}
    />
  );
}
```

Nothing registers a custom element here, in any of the three frameworks. The generated wrapper holds
the component's own `defineCustomElement` and calls it as the module is imported, and that one call
defines the other twenty eight tags. An event is a prop named `on` plus the event, capitalised, and
what the handler is given is the `CustomEvent` itself, so **the result is `event.detail`**.

### Vue

```sh
npm install ../capacitor-video-kit/capacitor-video-kit-1.3.0.tgz
```

```vue
<script setup lang="ts">
import { VeEditor } from 'capacitor-video-kit/vue';
import type { EditorSource, VideoEditorResult } from 'capacitor-video-kit/ui';

const sources: EditorSource[] = [
  { key: 'clip-a', fileName: 'flower.mp4', playbackUrl: '/media/flower.mp4' },
];

function onDone(event: CustomEvent<VideoEditorResult>) {
  console.log(event.detail.manifest);
}
</script>

<template>
  <VeEditor :sources="sources" :max-sources="100" @veDone="onDone" />
</template>
```

A prop may be written either way, `:max-sources` or `:maxSources`; Vue camelises what it is given
and the wrapper sets it on the element as a property, objects and arrays included. A listener is the
event's own name, and again the handler is given the `CustomEvent`.

`setEditorAssetPath` and `installEditorFonts` are the same two calls as in React, in `main.ts`.

### Angular

```sh
npm install ../capacitor-video-kit/capacitor-video-kit-1.3.0.tgz
```

```ts
import { Component } from '@angular/core';
import { VeEditor } from 'capacitor-video-kit/angular';
import type { EditorSource, VideoEditorResult } from 'capacitor-video-kit/ui';

@Component({
  selector: 'app-editor-screen',
  imports: [VeEditor],
  template: `
    <ve-editor
      [sources]="sources"
      [maxSources]="100"
      (veDone)="onDone($event)"
      (veCancel)="onCancel()"
    ></ve-editor>
  `,
})
export class EditorScreenComponent {
  readonly sources: EditorSource[] = [
    { key: 'clip-a', fileName: 'flower.mp4', playbackUrl: '/media/flower.mp4' },
  ];

  onDone(event: CustomEvent<VideoEditorResult>): void {
    console.log(event.detail.manifest);
  }

  onCancel(): void {}
}
```

The wrapper is a standalone component, so it goes in `imports` and there is no
`CUSTOM_ELEMENTS_SCHEMA` and no module. Inputs are camelCase, `[maxSources]`, and an output hands
over the `CustomEvent`, so `$event` is the event and `$event.detail` is the result. Under
`strictTemplates` a missing `[sources]` is a build error rather than an empty editor:

```
error NG8008: Required input 'sources' from component VeEditor must be specified.
```

A host installing this package from a checkout rather than a tarball also needs
`"preserveSymlinks": true` on both the `build` and the `test` target, for the reason in
[Install](installation.md#install).

### A Capacitor app, where the native engines do the rendering

Everything above is the same. What changes is that `host` is no longer left out, because on a phone
there is a real answer to every question the browser defaults were guessing at - including the
render, which the defaults leave null. The same object runs in a page too, which is where an app
under `ionic serve` finds itself: `composerMediaHost` is the browser defaults there and
`composerRenderHost` renders with the composer's web engine, so the one line that has to ask which it
is on is the app's own gallery pickers, handed over on a phone alone ([Native media host](#native-media-host) says why).

```ts
import { Capacitor } from '@capacitor/core';
import { Haptics, ImpactStyle, NotificationType } from '@capacitor/haptics';
import { Keyboard } from '@capacitor/keyboard';
import { VideoComposer, composerMediaHost, composerRenderHost } from 'capacitor-video-kit';
import { registerBackHandlerWith, type VideoEditorHost } from 'capacitor-video-kit/ui';

const host: VideoEditorHost = {
  // The browser defaults with the composer behind the probe, the filmstrip and the microphone, and
  // here its sound library too (see Native media host). On a phone the clip pickers are the app's
  // own, resolving null on a cancel (see Native hosts); in a page they are the browser's file inputs.
  // `pickImage` and `pickAudio`, which on iOS is already the kit's own document picker (see iOS host
  // setup), stay the defaults.
  media: composerMediaHost({
    ...(Capacitor.isNativePlatform() ? { pickers: { pickVideo, pickMedia } } : {}),
    sounds: 'native',
    release: ({ kept, dropped }) => discardRecordings(kept, dropped),
  }),
  // The render, over the same composer, on a phone and in a page alike. See below.
  render: composerRenderHost(),
  platform: {
    // No `fileUrl`: the default is `webViewUrl`, which sends a device path through Capacitor's local
    // server wherever the page has Capacitor.
    haptic: (kind) => {
      switch (kind) {
        case 'light':     void Haptics.impact({ style: ImpactStyle.Light }); break;
        case 'medium':    void Haptics.impact({ style: ImpactStyle.Medium }); break;
        case 'selection': void Haptics.selectionChanged(); break;
        case 'success':   void Haptics.notification({ type: NotificationType.Success }); break;
        case 'warning':   void Haptics.notification({ type: NotificationType.Warning }); break;
      }
    },
    keyboard: {
      subscribe: (listener) => {
        const handles = [
          Keyboard.addListener('keyboardWillShow', (info) => listener(info.keyboardHeight)),
          Keyboard.addListener('keyboardWillHide', () => listener(0)),
        ];
        return () => void Promise.all(handles).then((all) => all.forEach((handle) => void handle.remove()));
      },
      show: () => void Keyboard.show(),
    },
    // At 101, ahead of Ionic's own overlay handler at 100, so the editor closes its sheet before a
    // modal decides the press was for it; a press it has nothing to close for goes on down. `ionic`
    // here is Ionic's own Platform service, not the `platform` key this sits in.
    registerBackHandler: registerBackHandlerWith(ionic),
    confirm: (request) => presentNativeAlert(request),
    measureInsets: () => VideoComposer.systemInsets(),
    debug: !environment.production,
  },
};
```

The render is `composerRenderHost()` from the package root: the editor's render host over
`VideoComposer`, the same on a phone and in a page, because the composer's web implementation renders
too and `isSupported` asks whichever implementation is loaded. Every host used to write the same
sixty lines of it by hand, and got the same few of them wrong. What differs between hosts is what
happens to the file afterwards, and that is what the options are for:

```ts
import { composerRenderHost, readRenderFile } from 'capacitor-video-kit';

// An app that keeps its renders, in drafts or the gallery: nothing to say.
const render = composerRenderHost();

// An app whose render is only ever on its way to an upload.
const uploadRender = composerRenderHost({
  // The upload sends a File, so the render is read into one: `edited-<jobId>.mp4`, or `.webm` for
  // a browser's WebM. `UploadClip` is the app's own source type: an `EditorSource` with the `File`
  // on it, which the editor hands back untouched.
  toSource: async (result, { jobId }): Promise<UploadClip> => {
    const file = await readRenderFile(result.uri, `edited-${jobId}`);
    return {
      key: `edited-${jobId}`,
      fileName: file.name,
      file,
      sourcePath: result.uri,
      thumbnailUrl: result.posterUri || undefined,
    };
  },
  // Each earlier render's folder deleted before the next starts, so an edit made twice leaves one file.
  discardPreviousRenders: { storageKey: 'my-app.render-folders' },
  // Every failed render's reason in the app's own log, in production too.
  log: (...details) => console.error(...details),
});

// ...and when the upload flow ends, either way, so the last render is not left on disk either:
await uploadRender.discardRenders();
```

| Option | What it is for | Left out |
|---|---|---|
| `toSource(result, { jobId, batchId, manifest })` | The finished file as the source `veDone` carries as `stitched`. The editor does nothing with that source but hand it back, so what it carries is the host's: a `File` for an upload, which `readRenderFile(result.uri, name?)` reads, a name for the gallery. It may be async. What it throws fails the render: a `RenderFailedError` as it is, anything else as `unknown`. It is not called for a job that finished after the customer called the render off, since the editor would throw its source away. | `{ key: 'edited-<jobId>', fileName: 'edited.mp4', sourcePath: result.uri, thumbnailUrl: result.posterUri }`, the name `edited.webm` for the WebM a browser with no MP4 encoder writes, and no thumbnail when no poster could be cut. No `playbackUrl`, because the editor plays a source without one through `platform.fileUrl(sourcePath)`. |
| `discardPreviousRenders` | `true`, or `{ storageKey, remember }`. Deletes the folder of every earlier render with `VideoComposer.cleanup` before each new render starts, and makes `discardRenders()` do the same when the host's flow ends. The ids are written down in `localStorage` as each render starts, so a run the app was killed in is cleaned up by the next one; an id whose cleanup fails is kept for next time, and so is the folder of a render on the page that has not settled yet, since `cleanup` forgets the job in it and that render would never hear how it ended. Only the newest `remember` are kept at all. A host that already kept such a list names its key, and the folders on it are still deleted; an entry that is not a folder id of its own (empty, `.` or `..`) is dropped rather than handed to `cleanup`. | Off. Nothing is written down or deleted, and `discardRenders()` does nothing, which is right for an app that keeps its renders. The defaults once on are `capacitor-video-kit.render-folders` and 16. |
| `log(...details)` | Where failures are reported: a spec `toComposeSpec` refused, a job the composer failed, an input that could not be staged, a `toSource` that threw, a cleanup that did not go through, a platform that could not be asked what it can encode. The editor can show only one of four fixed sentences, so this is the only record of why. | The package's debug switch, which the editor sets from `platform.debug`, so these lines appear exactly when the editor's own do. |
| `ids()` | The job id and the folder id of one render, called once per render. Both must be new each time: composing under the id of a job that already exists answers with that job. A folder id that is empty, `.` or `..` fails the render as `unknown` before anything starts, because the native halves keep dots and `cleanup` of `..` would delete every job folder and the one they are in. | `render-<time>-<random>` and `edit-<time>-<random>`, from `crypto.getRandomValues`, since `crypto.randomUUID` is missing from a page served over plain http. |

What it does for every host, which is the part that was written wrong by hand:

**It draws with the editor's own raster context.** The editor hands it over as
`RenderRequest.raster`, made for the frame this render is at, and the spec is built with it, so every
layer in the file is drawn exactly as the preview drew it. That is why there is no `platform` to
pass: the context resolves the sticker URLs against the asset base of the Stencil runtime the editor
was loaded with, which the plugin at the root does not have, and a context built there could point a
sticker at a different file than the customer saw. Its `output` being `manifest.output` is what keeps
a 4K post's caption from being drawn at 720p and burned in soft.

**It reads each clip by the URL its engine can open.** `sourcePath` whenever there is one. Without
one, in a browser, `playbackUrl`, since the web engine opens whatever the page can, an object URL
from the editor's own picker included. On a phone only a `blob:` URL, which it writes out as a file
first (below); a WebView URL such as Capacitor's local server is nothing a native engine can open,
so a clip with only that is refused before any job as `unreadable_input`, naming the clip.

**It hands the engine files, not blobs.** A page holds some of a post as `blob:` URLs in the
WebView's own memory - a sound from the browser's sound library, a track the default picker read in
on iOS, a clip a host kept as bytes - and neither native engine can open one. Every render goes
through `withNativeRenderInputs(spec, render, signal)`, which stages each distinct blob through
`stageRenderInput`, a mebibyte per call, renders a copy of the spec that names the staged files, and
releases them once the job has settled. In a browser it is the render and nothing else. An input
that cannot be staged rejects with a `RenderInputError` in the composer's own terms, and the job
never starts: a blob that will not read - revoked by whatever minted it, or empty - is
`unreadable_input` naming the clip whose URL it was, and a write the phone refused is `no_space`
for a full disk and `unknown` otherwise.

**It listens before it starts.** `compose` answers with the job id at once and the rest arrives as
events, and a two second clip can finish before an `await` comes back, so the three listeners are on
before `compose` is called, match on the job id, and come off however the job ends. The render
settles on the job's own `completed` or `failed`, never on `compose`'s answer, because the staged
inputs are deleted the moment it settles.

**It honours the signal at the moment a cancel can name the job.** The editor aborts when the
customer backs out of the export screen or leaves mid render. An abort before `compose` never starts
the job; one while `compose` is on its way is cancelled the moment the composer has the job, since a
cancel sent before then names an id it has never heard of and is lost, and the encode runs on with
nobody waiting. Once the signal is aborted, whatever fails after settles as the abort and is not logged:
the `cancelled` that answers its own cancel, an encoder that broke as the cancel landed, an iOS job
`interrupted` by a customer leaving the app on the way out, a `compose` that rejected, a spec
refused, an input that would not stage, a `toSource` that threw, even a `RenderFailedError` it
worded itself. The editor has let go of the render, and a line in the log would read as a broken
render nobody had. A cancel nobody here asked for, with the signal still live, is reported like any
other failure. A job that finishes after all, its cancel having lost the race with the last frame,
settles as the abort too, and `toSource` is not called for a file nobody will use. The abort listener comes off when the job
settles, so a finished render sends no cancel when the editor leaves.

**It passes the host's size ceiling on.** `RenderRequest.maxBytes`, the host's own
`output.maxBytes` handed back, goes to `toComposeSpec` as it comes, and writes nothing when it is
unset ([A size ceiling is the host's to set](editor-customization.md#a-size-ceiling-is-the-hosts-to-set)).

**It rejects with `RenderFailedError` on the editor's union, whatever failed.** The composer's
`no_space`, `unreadable_input` and `too_large` carry straight across, a `RenderInputError` from
staging is read the same way, and everything else - an encoder, a muxer, an interrupted job, a
listener the bridge refused, a `toSource` that threw - is `unknown` and logged, because the editor
shows one sentence per code and a code it does not know reads as a blank apology. A render the
customer called off rejects with the signal's reason instead. The composer blames a failure on the
SEGMENT that had it, since split and duplicate put several segments over one source, and the
failure's `sourceKey` is that segment's clip key, on the base track or on any layer, so the host
hears about its own source. `instanceof` holds whichever door the class came through: every
instance carries a `Symbol.for` brand, and every copy of the class on the page - the root's,
`/ui`'s, `dist/components`' and the editor's own chunk's - looks for it. The editor also reads an
error's `name` and code, so one built without the brand is still heard.

**It does not call `prepareJob`.** That call takes ownership of its inputs and MOVES them into the
job folder, and the originals still belong to whatever step recorded or picked them: the customer
can step back, watch them, remove one, and come forward again. The composer reads each source where
it already is, and the job folder only ever holds the output.

A host that renders some other way - its own engine, a server - implements `EditorRenderHost` itself:
`toComposeSpec(manifest, uriByKey, ids, request.raster, { maxBytes: request.maxBytes })`, its own job,
and a `RenderFailedError` with a code on the union for every failure. The class is exported from the
root and from `capacitor-video-kit/ui`, and the editor recognises either.

### Native media host

`composerMediaHost(options?)`, from the package root, is `host.media` for a Capacitor app: the browser
defaults, with the composer behind every member a phone has a better answer for. It sits at the root
beside `composerRenderHost` for the same reason, that it calls the plugin and `capacitor-video-kit/ui`
never reaches `@capacitor/core`. Every Capacitor host used to write these few lines over
`VideoComposer` for itself, and the copies differed in ways that were mistakes: a probe and an extract
that read `sourcePath!` of a source with none, a probe that called a file the composer had opened
unreadable because a `<video>` could not open it too, a voiceover take kept by a name its folder
forgets within a day.

```ts
import { Capacitor } from '@capacitor/core';
import { composerMediaHost } from 'capacitor-video-kit';

// An app whose drafts keep bytes: its own gallery pickers on a phone, and everything else the kit's.
const media = composerMediaHost(Capacitor.isNativePlatform() ? { pickers: { pickVideo, pickMedia } } : {});

// An app that uploads, whose pickers are a service of its own: the service passes itself, and
// gives back a dropped clip itself, its object URL and its recording both, so its pickers are safe
// to use in a page too. Its sounds are the composer's, a file each in app storage.
class EditorMediaService {
  readonly media = composerMediaHost({
    pickers: this, // its pickVideo and pickImage; pickAudio is left to the kit
    sounds: 'native',
    release: (request) => this.release(request),
  });
  async pickVideo(): Promise<UploadClip | null> { /* the app's picker plugin */ }
  async pickImage(): Promise<PickedImage | null> { /* likewise */ }
  release({ kept, dropped }: ReleaseRequest): void { /* the app's own URLs and files */ }
}
```

What it answers, member by member:

| Member | On a phone | In a page |
|---|---|---|
| `probeDuration` | `VideoComposer.probe` on `sourcePath`, rounded. The browser probe, reading the source as the preview plays it, for a source with no path, a file the composer could not read, and one it opened with no finite length, where a `<video>` element sometimes knows better. A file the composer opened is 0 long rather than unreadable when the element cannot open it either, since a rejection is the editor's sentence for a clip that has gone. | the browser's |
| `thumbnails` | `VideoComposer.thumbnails` on `sourcePath`, each frame through `webViewUrl`, since the WebView may load the composer's JPEGs only through Capacitor's local server. The browser's canvas for a source with no path. A failure rejects, and the editor shows the poster frame for it. | the browser's |
| `findSubjects`, `stopFindingSubjects` | `VideoComposer.findSubjects` on `sourcePath`, its `subjectsProgress` for that file passed on, null where the phone has nothing to look with (an Android app built with `videokitSubjects = false`, the iOS simulator). The page's search for a source with no path, and the render host uses the page's track for that clip too. None with `subjects: false`. | MediaPipe's, in the page; none with `subjects: false` |
| `voice` | `startVoiceRecording` and `stopVoiceRecording`, with the codes the editor reads (`already_recording`, `permission_denied`) passed straight on. A take comes back as an object URL over its bytes, typed `audio/mp4`, or as its file when it could not be read quickly (below). | none, as the browser defaults have none: the web composer's recorder answers a `videokit-file:` name, which the preview cannot play |
| `sounds` | the browser library unless `sounds: 'native'` | the browser library either way: the web composer keeps its sounds in the same IndexedDB store |
| pickers, `release` | the host's, and the browser's where it brought none | the same |

**A voiceover take comes back as bytes, not as the recorder's file.** Both recorders write the take
into their cache folder, `video-composer/voice` under the app's caches, which the plugin's next load
empties of anything a day old and the system may empty sooner. The preview and the render would read
that file well enough, but a draft is kept for longer than a day, and a host that keeps a draft's
files by name - a path beats a copy, for a clip that is already in the customer's library - reopened
it to a voiceover with nothing behind it. So the take is read into the page through Capacitor's local
server and handed over exactly as a browser's sound is: the preview plays it, a draft keeps its bytes,
and a render on a phone writes it out as a file of its own again (`withNativeRenderInputs`), named
`.m4a` after its type. A take is AAC at 96 kbps in one channel, under a megabyte a minute. One that
cannot be read into the page, or not within three seconds, is handed over by its file instead, which
still plays and renders that day, rather than lost over a draft reopened tomorrow: the editor gives
the whole stop eight seconds, the recorder's own included, before it tells the customer the take could
not be saved. A host that keeps a draft past a day reads such a take with `readVoiceTake(uri)` from
`capacitor-video-kit/ui` before it files the draft: the read the kit makes, typed the same way.

The copy is held in memory for as long as the page lives, since no take's URL is revoked: `release`
names sources and never a take, and a kept take is read again after the editor has gone, by a draft,
a render or an edit opened again on the same manifest. A take the editor throws away is held too,
because a stop cannot say who is waiting on it: the microphone turned straight back off when the
sheet closed or lost its room while the permission prompt was up, or the editor taken away mid take.
Those are a moment long, or one take. A recording a reloaded page left running, which the sheet
stops after a start refused as `already_recording` and which can run for minutes, is handed back as
its file without being read.

The recorder is on by default on a phone, and it asks for the microphone on the first take: an iOS
host declares `NSMicrophoneUsageDescription` ([iOS host setup](installation.md#ios-host-setup)) or passes `voice: false`, since iOS
terminates an app that asks without one. Android's `RECORD_AUDIO` comes with the kit's own manifest.

| Option | What it is for | Left out |
|---|---|---|
| `pickers` | `{ pickVideo?, pickMedia?, pickImage?, pickAudio? }`, the app's own, on every platform, each resolving null on a cancel. Each is called as a method of the object it came on, so a service can pass itself. A host that brings `pickVideo` and no `pickMedia` gets no `pickMedia` at all, so that with `editing.pictures` on the editor's clip pickers fall back on its own `pickVideo` rather than on a file input that hands a phone a clip with no path. In a page, object URLs a host's picker mints (`pickMediaFiles` is one) are held until its own `release` revokes them, since the browser host's revokes only its own. So a host whose `release` gives back what its pickers mint, as the service above does, passes them everywhere, and one whose pickers are meant for a phone passes them only there: `composerMediaHost(Capacitor.isNativePlatform() ? { pickers } : {})`. | the browser host's: file inputs, and for `pickAudio` on iOS in a Capacitor app the kit's own document picker, which is why a native host leaves that one out |
| `release` | What the app gives back once the edit has settled what it dropped ([What the host supplies](editor-customization.md#what-the-host-supplies)). It runs after the browser host's own, which revokes only the object URLs its own pickers minted, so a host that keeps any browser picker has those given back too and never has one of its own revoked. | the browser host's alone |
| `sounds` | `'browser'`, `'native'`, or an `EditorSoundLibrary` of the host's own, used on every platform. `'native'` is the composer's library: a file per sound in the app's storage with a record beside it, the compressed track remuxed where the platform can manage it rather than decoded. A sound is a `file://` URI that the preview plays through `platform.fileUrl` and the engine reads where it is, so a draft that keeps paths keeps it for as long as it is in the library. `extract` reads `sourcePath`, or `playbackUrl` for a source with no path, and names the sound after the video without its extension, or leaves a source with no name to the composer, which names the sound after the file it read. `'browser'` keeps each sound in the page's IndexedDB as a WAV, about ten megabytes a minute, as a `blob:` URL a draft keeps the bytes of and a render stages. | `'browser'` |
| `soundCatalogue` | The app's music library, an `EditorSoundCatalogue`, used on every platform: ready-made tracks in categories, one tab each on the Sound sheet ([the music library](editor-customization.md#what-the-host-supplies)). Its two methods are called on the object they came on, so a service can pass itself. | none, and the sheet has no tabs |
| `voice` | `false` for no voiceover sheet, or an `EditorVoiceHost` of the host's own, used on every platform. | the composer's recorder on a phone, none in a page |
| `subjects` | `false` for no Focus tool, on every platform: what an Android app built with `videokitSubjects = false` passes ([Finding the subjects in footage](media.md#finding-the-subjects-in-footage)). | the composer's segmenter on a phone, MediaPipe's in a page |

The platform is read once, when the host is made: it cannot change under a page, and whether `voice`
is there at all is what decides whether the editor offers the voiceover sheet.

### What is left in the application

The editor replaced one function, `VideoEditorService.open(clips)`, and the parts of it that were
never editing stayed where they were.

| The old call | Where it lives now |
|---|---|
| `open(clips, manifest, maxClips)` | `<ve-editor [sources] [manifest] [maxSources]>`, placed in whatever the application shows a full screen step in |
| the modal dismissing with `confirm` and data | `veDone`, with the same result object |
| the modal dismissing with `back` | `veCancel` |
| `VideoRenderService` | `host.render`: `composerRenderHost()` from the package root, with what the application does with the file in its `toSource` |
| `discardUnusedClips` | `host.media.release`, handed to `composerMediaHost({ release })` and still in the application, which is the only place that knows two keys can share one file |
| `VideoComposer.systemInsets()` | `host.platform.measureInsets` |
| the upload that follows | untouched. The editor hands back sources and a manifest and has no idea an upload exists |
