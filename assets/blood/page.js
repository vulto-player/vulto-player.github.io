// The red page: fits the live Vulto to its frame, answers its window buttons, and moves
// the line between the blue and the red picture.
import { start } from "./host.js";

const TITLES =
  "low-tide-signal saffron-ascent below-the-quiet salt-meridian the-ninth-lantern paper-moons glass-quarter ember-road ostrel-crossing quiet-orbit unlit-room ash-orchard winterline sable-county night-gardeners the-long-ferry copper-district hollow-pines signal-fires far-station the-last-usher";

const app = document.querySelector(".app");
const surface = document.getElementById("surface");
const say = (state) => (app.dataset.state = state);

// Vulto never has a window narrower than 1024, so a small frame shows a wide window, smaller.
// A phone gets 720, where words can still be read. On a very large screen it grows with the page.
function fit() {
  const { clientWidth: w, clientHeight: h } = app;
  if (!w || !h) return;
  const page = parseFloat(getComputedStyle(document.documentElement).fontSize) / 17;
  const wide = w < 700 ? 720 : Math.max(1024, w / Math.max(1, page));
  const scale = w / wide;
  surface.style.width = `${wide}px`;
  surface.style.height = `${h / scale}px`;
  surface.style.transform = `scale(${scale})`;
  app.style.setProperty("--scale", scale);
}
new ResizeObserver(fit).observe(app);
fit();

let stop = null;
let busy = false;
async function open() {
  if (busy) return;
  busy = true;
  say("loading");
  try {
    stop ??= await start({ pictures: TITLES.split(" "), onPressed: pressed });
    say("live");
  } catch (error) {
    console.error(error);
    say("failed");
  }
  busy = false;
}
open();

// Until somebody clicks in it, the wheel moves the page and not the app.
let mine = false;
app.addEventListener("pointerdown", () => (mine = true));
app.addEventListener("pointerleave", (e) => e.pointerType === "mouse" && (mine = false));
app.addEventListener("wheel", (e) => mine || e.stopPropagation(), { capture: true, passive: true });

let pointerId = 0;
surface.addEventListener("pointerdown", (e) => ({ pointerId } = e));

// A finger moves what is under it: the app while it has somewhere to go, then the page.
let finger = null;
surface.addEventListener(
  "touchstart",
  (e) => (finger = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY, own: null } : null),
  { passive: true },
);
surface.addEventListener(
  "touchmove",
  (e) => {
    if (!finger || finger.own === false) return;
    const { clientX, clientY } = e.touches[0];
    const scale = Number(app.style.getPropertyValue("--scale")) || 1;
    const wheel = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      clientX,
      clientY,
      deltaX: (finger.x - clientX) / scale,
      deltaY: (finger.y - clientY) / scale,
    });
    surface.dispatchEvent(wheel);
    if (finger.own === null) {
      finger.own = wheel.defaultPrevented;
      if (finger.own) surface.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerId }));
    }
    if (finger.own) e.preventDefault();
    finger.x = clientX;
    finger.y = clientY;
  },
  { passive: false },
);

// The app's own window buttons. Closing really closes it; minimising only puts it away.
const again = app.querySelector(".again");
function pressed(button) {
  // 4: "Download Vulto" in the note about a part the page has not got.
  if (button === 4) { location.href = "../"; return; }
  if (document.fullscreenElement) document.exitFullscreen();
  else if (button === 2) app.requestFullscreen?.().catch(() => {});
  if (button === 2) return;
  if (button === 3) {
    stop?.();
    stop = null;
  }
  say(button === 3 ? "closed" : "away");
  again.focus({ preventScroll: true });
}
again.addEventListener("click", async () => {
  await open();
  surface.focus({ preventScroll: true });
});

// The one shortcut the app shows. Browsers want it for themselves, so it counts only inside the app.
surface.addEventListener("keydown", (e) => {
  if (!e.ctrlKey || e.altKey || e.shiftKey || e.key.toLowerCase() !== "k") return;
  e.preventDefault();
  [...surface.querySelectorAll("button")].find((b) => (b.ariaLabel ?? b.textContent).endsWith("Ctrl K"))?.click();
});

const line = document.querySelector(".compare input");
const draw = () => line.parentElement.style.setProperty("--x", `${line.value}%`);
line.addEventListener("input", draw);
draw();
