import { ArrowUpRight } from 'lucide-react';
import { Component, createRef, type ReactNode } from 'react';
import { OrbitMark } from '../components/Brand';
import { REDUCED_MOTION } from '../app/useMedia';

const suggestions = [
  ['看看手机现在在哪里', '观察手机当前界面，告诉我现在在哪个 App，以及有哪些可用的操作。'],
  ['了解当前页面', '观察当前手机界面，说明有哪些可点击的控件；先不要操作。'],
  ['查看可用应用', '列出手机上当前可启动的应用，先不要打开任何应用。'],
];

interface StageProps {
  empty: boolean; messages: ReactNode; children: ReactNode; onPrompt(prompt: string): void;
}
type Placement = { form: HTMLFormElement; top: number };

export class ConversationStage extends Component<StageProps> {
  private dock = createRef<HTMLDivElement>();
  private frame?: number;

  getSnapshotBeforeUpdate(previous: StageProps): Placement | null {
    if (!previous.empty || this.props.empty || window.matchMedia?.(REDUCED_MOTION).matches) return null;
    const form = this.dock.current?.querySelector<HTMLFormElement>('.composer');
    if (!form || form.closest('[inert]')) return null;
    return { form, top: form.getBoundingClientRect().top };
  }

  componentDidUpdate(_previous: StageProps, _state: unknown, before: Placement | null) {
    if (!before) return;
    const { form, top } = before;
    const delta = top - form.getBoundingClientRect().top;
    if (Math.abs(delta) < 1) return;
    form.style.transition = 'none';
    form.style.transform = `translateY(${delta}px)`;
    // 提交反向位移，即使 React 更新与下一次 rAF 落在同一次绘制也能从原位起步。
    void getComputedStyle(form).transform;
    this.frame = requestAnimationFrame(() => {
      form.style.removeProperty('transition');
      form.style.removeProperty('transform');
      this.frame = undefined;
    });
  }

  componentWillUnmount() {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
  }

  render() {
    const { empty, messages, children, onPrompt } = this.props;
    return <div className={'conversation-stage' + (empty ? ' is-empty' : '')}>
      {messages}
      <div className="composer-dock" ref={this.dock}>
        {empty && <div className="welcome"><OrbitMark size={40} /><h2>今天想完成什么？</h2></div>}
        {children}
        {empty && <div className="suggestions">{suggestions.map(([label, prompt]) =>
          <button key={label} onClick={() => onPrompt(prompt)}>{label}<ArrowUpRight size={14} /></button>)}</div>}
      </div>
    </div>;
  }
}
