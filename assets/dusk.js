// The one script of this page: the sunset behind the big words climbs as they cross the screen.
// Without it, on a phone, or when less motion is asked for, the picture stands still in the letters.
const section = document.querySelector("[data-scroll-moment]");
const words = section?.querySelector(".giant");
if (words) {
  const still = matchMedia("(prefers-reduced-motion: reduce), (max-width: 39.99rem)");
  const move = () => {
    const box = section.getBoundingClientRect();
    const passed = (innerHeight - box.top) / (innerHeight + box.height);
    const at = still.matches ? 0.5 : Math.min(1, Math.max(0, passed));
    words.style.setProperty("--y", `${58 - 52 * at}%`);
  };
  let asked = 0;
  const ask = () => {
    cancelAnimationFrame(asked);
    asked = requestAnimationFrame(move);
  };
  addEventListener("scroll", ask, { passive: true });
  addEventListener("resize", ask);
  move();
}
