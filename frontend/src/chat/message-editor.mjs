/** 编辑指定历史轮次并重新生成；取消时恢复原来的输入草稿。 */
export class MessageEditor {
  editing = false;
  previousDraft = '';
  revision = 0;
  editingRevision = 0;
  constructor(textarea, banner, sendLabel) {
    this.textarea = textarea; this.banner = banner; this.sendLabel = sendLabel;
    textarea.addEventListener('input', () => { this.revision++; });
    banner.querySelector('button').addEventListener('click', () => this.cancel());
  }
  start({ text, taskId }) {
    if (!this.editing) this.previousDraft = this.textarea.value;
    this.editing = true; this.taskId = taskId; this.revision++; this.editingRevision++;
    this.textarea.value = text; this.banner.hidden = false; this.sendLabel.textContent = '保存并重新生成';
    this.textarea.focus(); this.textarea.setSelectionRange(text.length, text.length);
  }
  reset() {
    this.editing = false; this.taskId = undefined; this.previousDraft = ''; this.banner.hidden = true;
    this.sendLabel.textContent = '发送'; this.revision++; this.editingRevision++;
  }
  cancel() {
    if (!this.editing) return;
    this.textarea.value = this.previousDraft; this.reset(); this.textarea.focus();
  }
  capture() { return { value: this.textarea.value, revision: this.revision, taskId: this.taskId, editingRevision: this.editingRevision }; }
  accepted(submission) {
    // 提交等待期间如果用户写了下一条草稿，不能被上一次请求的响应清空。
    if (submission.revision !== this.revision || submission.value !== this.textarea.value) {
      if (submission.taskId && submission.editingRevision === this.editingRevision) {
        const draft = this.textarea.value;
        this.reset(); this.textarea.value = draft;
      }
      return;
    }
    const draft = this.editing ? this.previousDraft : '';
    this.reset(); this.textarea.value = draft;
  }
}
