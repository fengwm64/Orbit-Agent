/** 模型是本条待发送消息的选择；服务端确认运行后再同步实际模型。 */
export class ModelSelector {
  supported = false;
  dirty = false;
  catalog = '';
  constructor(select) {
    this.select = select;
    select.addEventListener('change', () => { this.dirty = true; });
  }
  get value() { return this.select.value || undefined; }
  update(state) {
    const choices = state.models ?? (state.model ? [{ id: state.model, name: state.model }] : []);
    const catalog = JSON.stringify(choices);
    if (this.catalog !== catalog) {
      const previous = this.value;
      this.select.replaceChildren(...choices.map(model => {
        const option = document.createElement('option');
        option.value = model.id; option.textContent = model.name || model.id;
        option.title = `${model.id}${model.input?.includes('image') ? ' · 支持图片' : ''}`;
        return option;
      }));
      this.select.value = this.dirty && choices.some(model => model.id === previous) ? previous : state.model;
      this.catalog = catalog;
    }
    if (!this.dirty || (state.status === 'running' && state.busy)) {
      this.select.value = state.model;
      this.dirty = false;
    }
    this.supported = !!state.capabilities?.modelSelection;
    this.select.title = this.supported ? '所选模型随下一条消息生效，保留当前对话上下文' : '更新工作台后端后可选择模型';
    this.setBusy(state.busy);
  }
  setBusy(busy) { this.select.disabled = !this.supported || busy; }
}
