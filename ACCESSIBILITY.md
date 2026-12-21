# The accessible page

`accessible.html` is a second page on the wfweb server for operators who use a
screen reader (NVDA, JAWS, VoiceOver). It is served next to the standard page:

    https://<host>:8080/accessible.html

The standard page's start screen links to it first in reading order. Both
pages can be open at once, on the same or on different computers, and drive
the same radio: they share the server, the WebSocket, the commands and the
audio. Nothing in the standard page changes for sighted operators.

## What it does now

| Area | On the page |
|------|-------------|
| Connection | What the server and the radio are doing, in a sentence; spoken when the connection is lost and back |
| Shared Station | Sign-in form; the seat in words, with Take, Release, Ask, Withdraw, Hand over and Decline buttons; an Account section with Change password and Sign out; a visitor the station lets in without an account is told what they may do and gets a Sign in button (Cancel puts the form away and they go on listening) |
| Frequency | Shown as text (`14.074 MHz`); a box to type one (`14.074`, `14074`, `7074k`); tuning step; Tune up and down |
| VFO | A, B, swap, copy A to B, split |
| Mode and filter | Two lists, the radio's own modes and filters |
| Transmit | One button: press to transmit, again to receive. Escape always unkeys. 3 minutes at most, as on the standard page |
| Audio | Receive audio and microphone on and off, volume in this browser |
| Levels | AF gain, RF gain, squelch, RF power, mic gain, in percent |
| Band | The radio's bands in a list with their edges (`20m (14 to 14.350 MHz)`), Go to band: the band's last frequency, mode and filter from the radio's band memory, the band you are on steps through its three memories (the BAND picker's rule) |
| Receive settings | Preamp, attenuator (one or the other, as on the radio) and AGC as lists of the radio's own settings, shown only on radios that have them; noise blanker, noise reduction and auto notch as checkboxes |
| Transmit settings | Speech compressor and monitor checkboxes; on radios with an antenna tuner, a tuner checkbox and a Start a tune button |
| Radio power | Turn the radio on or off, on radios that can be; turning off asks first |
| CW | Send a typed line through the radio's keyer (paced like the standard page's CW bar), stop, speed in WPM, the station's ten CW macros as buttons with [CALL] and [QSO] filled in, and the CW decoder: decoded text in a box to read with the arrow keys, new words spoken as phrases (calls and Q codes letter by letter), the last line on request |
| Meters | S-meter in S units (`S7`, `S9 plus 20 dB`); power in watts and SWR while transmitting, read on request |

Spoken by themselves (an option turns each off): the frequency where tuning
stops, the mode and the filter, transmit and receive, the seat changing
hands, sign-in, errors and refusals ("Take the seat first").

## Keyboard

The page uses no single-key shortcuts, so the screen reader's own keys and
every form control work as on any web page. Shortcuts are `Alt+Shift`
chords and work anywhere on the page, also in a text box:

| Keys | Does |
|------|------|
| `Alt+Shift+F` | Say the frequency, mode and VFO |
| `Alt+Shift+S` | Say the S-meter, or power and SWR while transmitting |
| `Alt+Shift+G` | Go to the frequency box |
| `Alt+Shift+B` | Go to the band list |
| `Alt+Shift+C` | Go to the CW text box |
| `Alt+Shift+1` ... `Alt+Shift+0` | Send CW macro 1 to 10 |
| `Alt+Shift+R` | Read the last line of decoded CW |
| `Alt+Shift+Up` / `Down` | Tune one step |
| `Alt+Shift+T` | Transmit, or back to receive |
| `Alt+Shift+X` | Stop everything: back to receive, and stop any CW being sent |
| `Escape` | Back to receive, and stop sending CW |

In a text box a screen reader keeps the first Escape for itself (NVDA leaves
focus mode with it), so the radio stays on transmit until a second Escape.
There, press Escape twice, or use `Alt+Shift+X` or `Alt+Shift+T`: Alt chords
reach the page at once. Found on a real FT-991A with NVDA.

Space and the arrow keys never key or tune the radio here, unlike the
standard page; a focused button or list behaves as the screen reader expects.

## Not on this page yet

The standard page's other features: FT8/FT4, JS8, editing the CW macros,
CW break-in, the browser sidetone and the paddle, the decoder's tuning aids,
RTTY, SSTV, packet, FreeDV and RADE, the contest keyer, memories, the
logbook, the scope, antenna selection, repeater tones and offset, filter
width, PBT and shape, the compressor level, monitor level and transmit
bandwidth, recording, the station settings, Shared Station first-time setup
and administration. The Standalone (browser-only) build has no accessible page
yet either.

`tests/a11y_parity_gaps.txt` is the exact list, kept by the parity check below.

## Rules for this page

1. **Real HTML controls, each with a label.** A button, a list, a slider, a
   text box. No canvas or icon carries information that is not also text.
2. **One heading per section.** Screen reader users move by headings: every
   feature gets an `h2` and stays under it.
3. **Speak results, not streams.** Use `announce()` in `accessible.js`:
   polite for news, urgent (`announce(text, true)`) only for transmit state
   and errors. Anything that updates many times a second (meters, the knob)
   is debounced or read on request.
4. **Nothing transmits by accident.** Keying is the Transmit button,
   `Alt+Shift+T`, Start a tune (the tuner's few seconds of carrier, which
   its button and description say), or CW sent from the CW section (Send,
   a macro button or `Alt+Shift+1`-`0`, in CW mode only). Escape and `Alt+Shift+X` always unkey and stop
   CW (in a text box, Escape twice). No plain key does anything.
   One exception, from the radio: the Yaesu FT-991A has no CAT command that
   stops CW text once it plays it (it is sent through the radio's message
   memory, up to 50 characters at a time). There a stop drops what has not
   reached the radio and the part it already has plays out; the page says
   "Can't stop the radio mid-message. Stopping after this part." A radio with
   no way to send CW text at all is refused with a message, never shown as sent.
   The Transmit button and `Alt+Shift+T` refuse outside CW until receive
   audio and the microphone are on. In CW they key without either, since
   the radio's keyer makes the signal, and the page says "Transmitting, CW".
5. **Same protocol as index.html.** The page sends the same commands and
   reads the same messages. When a handler here follows one in index.html,
   the comment names it.
6. **Plain words.** "Take the seat first" rather than a code or an icon name.

## Keeping up with new features

`tests/a11y_parity.py` reads index.html's `handleMessage()` and the commands
it sends, and checks which of them the accessible page uses. The ones it
does not are listed in `tests/a11y_parity_gaps.txt`. The check
(`tests/test_a11y_parity.py`, or `python3 tests/a11y_parity.py`) fails
when index.html gains a message or command that is in neither, so a new
feature is not missed:

- add it to `accessible.js` (and its controls to `accessible.html`), or
- run `python3 tests/a11y_parity.py --update` to list it as a known gap,
  and add it to "Not on this page yet" above.

It also says when a listed gap is covered and can come off the list.

## Testing a change

- Run `scripts/testrig.sh up 1` and open `https://127.0.0.1:9080/accessible.html`
  for a radio without a radio.
- Try the change with a screen reader: NVDA with Firefox or Chrome on
  Windows, VoiceOver with Safari on a Mac. Move by headings (`H`), by form
  controls (`F`), and listen to what is spoken by itself.
- An automated check (axe-core) catches missing labels and contrast, but not
  whether the page makes sense spoken. Blind operators testing it does.
