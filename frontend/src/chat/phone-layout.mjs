const layoutKey = Symbol.for('orbit.phone-layout');
const pixels = value => Number.parseFloat(value);
const horizontal = (style, prefix) => pixels(style[`${prefix}Left`]) + pixels(style[`${prefix}Right`]);
const vertical = (style, prefix) => pixels(style[`${prefix}Top`]) + pixels(style[`${prefix}Bottom`]);

/** 按视频真实比例与可用高度决定侧栏宽度，保留少量边距，其余空间交给对话。 */
export class PhoneLayout {
  frame;
  constructor({ workspace, stage, phone, canvas }) {
    workspace[layoutKey]?.dispose();
    this.workspace = workspace; this.stage = stage; this.phone = phone; this.canvas = canvas;
    workspace[layoutKey] = this;
    this.schedule = () => {
      if (this.frame !== undefined) return;
      this.frame = requestAnimationFrame(() => { this.frame = undefined; this.update(); });
    };
    this.resize = new ResizeObserver(this.schedule);
    this.resize.observe(workspace); this.resize.observe(stage);
    this.videoSize = new MutationObserver(this.schedule);
    this.videoSize.observe(canvas, { attributes: true, attributeFilter: ['width', 'height'] });
    document.addEventListener('fullscreenchange', this.schedule);
    this.schedule();
  }
  update() {
    if (this.stage.hidden || this.phone.hidden || !this.stage.clientHeight) return;
    const ratio = this.canvas.width / this.canvas.height;
    const workspaceStyle = getComputedStyle(this.workspace);
    const stageStyle = getComputedStyle(this.stage);
    const phoneStyle = getComputedStyle(this.phone);
    const panelStyle = getComputedStyle(this.stage.parentElement);
    const borderX = pixels(phoneStyle.borderLeftWidth) + pixels(phoneStyle.borderRightWidth);
    const borderY = pixels(phoneStyle.borderTopWidth) + pixels(phoneStyle.borderBottomWidth);
    const panelBorder = pixels(panelStyle.borderLeftWidth) + pixels(panelStyle.borderRightWidth);
    const availableHeight = Math.max(0, this.stage.clientHeight - vertical(stageStyle, 'padding') - borderY);
    let stageWidth = this.stage.clientWidth;
    if (!document.fullscreenElement) {
      const availableWidth = this.workspace.clientWidth - horizontal(workspaceStyle, 'padding');
      const share = workspaceStyle.display === 'grid' ? pixels(workspaceStyle.getPropertyValue('--device-max-share')) : 1;
      const maximum = Math.min(pixels(workspaceStyle.getPropertyValue('--device-max-width')), availableWidth * share);
      const minimum = Math.min(pixels(workspaceStyle.getPropertyValue('--device-min-width')), maximum);
      const natural = availableHeight * ratio + borderX + horizontal(stageStyle, 'padding') + panelBorder;
      const sidebar = Math.ceil(Math.min(maximum, Math.max(minimum, natural)));
      const width = `${sidebar}px`;
      if (this.workspace.style.getPropertyValue('--device-width') !== width) this.workspace.style.setProperty('--device-width', width);
      stageWidth = sidebar - panelBorder;
    }
    const width = Math.max(0, Math.min(availableHeight * ratio, stageWidth - horizontal(stageStyle, 'padding') - borderX));
    const nextWidth = `${width.toFixed(2)}px`, nextHeight = `${(width / ratio).toFixed(2)}px`;
    if (this.phone.style.width !== nextWidth) this.phone.style.width = nextWidth;
    if (this.phone.style.height !== nextHeight) this.phone.style.height = nextHeight;
  }
  dispose() {
    this.resize.disconnect(); this.videoSize.disconnect();
    document.removeEventListener('fullscreenchange', this.schedule);
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    if (this.workspace[layoutKey] === this) delete this.workspace[layoutKey];
  }
}
