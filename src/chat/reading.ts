// Both the Safari panel and the iOS app show the start of a long answer.
// WebKit can deliver a scroll event *after* another frame of text has arrived.
// Sample position before changing the DOM as well as on native scroll events.
export function trackReading(thread: HTMLElement, jump: HTMLButtonElement) {
  let following = true;
  let lastTop = thread.scrollTop;
  const opened = new WeakSet<HTMLElement>();

  const scrollToEnd = (): void => {
    following = true;
    jump.hidden = true;
    thread.scrollTop = thread.scrollHeight;
    lastTop = thread.scrollTop;
  };

  function observeScroll(): void {
    const top = thread.scrollTop;
    if (top === lastTop) return; // Our own movement, including the opening cap.
    const gap = thread.scrollHeight - thread.clientHeight - top;
    if (top < lastTop && gap > 1) following = false;
    else if (top > lastTop && gap < 24) following = true;
    lastTop = top;
    jump.hidden = following || gap < 24;
  }

  function followEnd(): void {
    if (following) scrollToEnd();
    else jump.hidden = thread.scrollHeight - thread.clientHeight - thread.scrollTop < 24;
  }

  function followAnswer(answer: HTMLElement): void {
    if (following && !opened.has(answer)) {
      const gap = thread.scrollHeight - thread.clientHeight - thread.scrollTop;
      if (gap > 1) {
        const room = Math.max(0, answer.getBoundingClientRect().top - thread.getBoundingClientRect().top - 12);
        if (gap > room + 1) {
          opened.add(answer);
          following = false;
          thread.scrollTop += room;
          lastTop = thread.scrollTop;
        }
      }
    }
    followEnd();
  }

  jump.addEventListener("click", scrollToEnd);
  thread.addEventListener("scroll", observeScroll, { passive: true });
  thread.addEventListener("wheel", (e) => {
    if (e.ctrlKey || e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    if (e.deltaY < 0) following = false;
    // A wheel fling can land at the previous frame's bottom. Remember the
    // user's intent before the next rendered line moves that bottom again.
    else if (!following && e.deltaMode === 0 && e.deltaY > 0 &&
      e.deltaY >= thread.scrollHeight - thread.clientHeight - thread.scrollTop) following = true;
  }, { passive: true });
  let touchY = 0;
  thread.addEventListener("touchstart", (e) => {
    touchY = e.touches[0]?.clientY ?? 0;
  }, { passive: true });
  thread.addEventListener("touchmove", (e) => {
    const y = e.touches[0]?.clientY ?? touchY;
    if (y > touchY + 4) following = false;
    if (Math.abs(y - touchY) > 4) touchY = y;
  }, { passive: true });
  new ResizeObserver(followEnd).observe(thread);
  return { scrollToEnd, followEnd, observeScroll, followAnswer };
}
