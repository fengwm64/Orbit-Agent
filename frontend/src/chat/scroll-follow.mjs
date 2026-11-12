/** 跟随意图与滚动位置分开；内容增长不会被误判为用户离开底部。 */
export class ScrollFollow {
  following = true;
  frame;
  constructor(viewport, content, jump) {
    this.viewport = viewport; this.jump = jump; this.lastTop = viewport.scrollTop;
    this.onScroll = () => {
      const top = viewport.scrollTop;
      if (viewport.scrollHeight - top - viewport.clientHeight < 8) this.following = true;
      else if (top < this.lastTop - 1) this.following = false;
      this.lastTop = top;
      jump.hidden = this.following;
    };
    this.onJump = () => { this.following = true; this.scroll(); };
    viewport.addEventListener('scroll', this.onScroll, { passive: true });
    jump.addEventListener('click', this.onJump);
    this.resize = new ResizeObserver(() => this.scroll());
    this.resize.observe(viewport); this.resize.observe(content);
  }
  scroll() {
    this.jump.hidden = this.following;
    if (this.frame !== undefined) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined;
      if (!this.following) return;
      this.viewport.scrollTo({ top: this.viewport.scrollHeight, behavior: 'instant' });
      this.lastTop = this.viewport.scrollTop;
      this.jump.hidden = true;
    });
  }
  reset() { this.following = true; this.scroll(); }
  dispose() {
    this.resize.disconnect(); this.viewport.removeEventListener('scroll', this.onScroll);
    this.jump.removeEventListener('click', this.onJump);
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
  }
}
