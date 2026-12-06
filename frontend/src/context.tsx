import { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowLeft, Copy, Download, RefreshCw } from 'lucide-react';
import { api } from './app/api';
import type { ModelRequest, ModelRequestMetadata } from './app/types';
import { Brand } from './components/Brand';
import { Button } from './components/Button';
import '../styles.css';
import { initializeTheme } from './app/theme';

initializeTheme();

function readable(value: unknown): string {
  if (typeof value === 'string') {
    if (value.startsWith('data:image/')) return `[图像 Base64，${value.length} 字符；完整数据见下载 JSON]`;
    try { return readable(JSON.parse(value)); } catch { return value; }
  }
  if (Array.isArray(value)) return value.map(readable).join('\n\n');
  if (value && typeof value === 'object') return Object.entries(value).map(([key, child]) => `${key}: ${readable(child)}`).join('\n');
  return String(value);
}
function RequestViewer() {
  const conversation = new URLSearchParams(location.search).get('conversation') ?? '';
  const [entries, setEntries] = useState<ModelRequestMetadata[]>([]);
  const [selected, setSelected] = useState('');
  const [entry, setEntry] = useState<ModelRequest>();
  const [format, setFormat] = useState('plain');
  const [debugRequests, setDebugRequests] = useState<boolean | undefined>(undefined);
  const [status, setStatus] = useState('正在读取请求列表…');
  const refresh = useCallback(async () => {
    if (!conversation) { setStatus('缺少 conversation 参数，请从工作台打开此页面。'); return; }
    try {
      const [list, bootstrap] = await Promise.all([
        api.requests(conversation),
        api.bootstrap().catch(() => undefined),
      ]);
      if (bootstrap?.capabilities) setDebugRequests(Boolean(bootstrap.capabilities.debugRequests));
      setEntries(list);
      const id = list.some(item => item.id === selected) ? selected : list.at(-1)?.id ?? '';
      setSelected(id); setStatus(`${list.length} 份请求；点击刷新查看后续回合。`);
      if (!id) { setEntry(undefined); return; }
      setEntry(await api.request(conversation, id));
    } catch (error) { setStatus(error instanceof Error ? error.message : String(error)); }
  }, [conversation, selected]);
  useEffect(() => { void refresh(); }, []);
  useEffect(() => { if (selected) void api.request(conversation, selected).then(setEntry).catch(error => setStatus(error.message)); }, [selected, conversation]);
  const body = entry ? format === 'plain' ? readable(entry.payload) : JSON.stringify(entry.payload, (_key, value) => typeof value === 'string' && value.startsWith('data:image/') ? `[图像 Base64，${value.length} 字符]` : value, 2) : '尚无请求，请先发送任务。';
  const copy = async () => { try { await navigator.clipboard.writeText(body); setStatus('已复制当前视图。'); } catch { setStatus('复制失败，请手动选择文字。'); } };
  const download = () => {
    if (!entry) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(entry.payload, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a'); link.href = url; link.download = `${entry.role}-${entry.id}.json`; link.click(); URL.revokeObjectURL(url);
  };
  return <main className="diagnostic-page">
    <header><Brand /><a href="/"><ArrowLeft size={15} />返回工作台</a><Button size="sm" onClick={() => void refresh()}><RefreshCw size={14} />刷新</Button>
      <select aria-label="选择模型请求" value={selected} onChange={event => setSelected(event.target.value)}><option value="">尚无请求</option>{entries.map(item => <option key={item.id} value={item.id}>{item.model} · {item.timestamp}</option>)}</select>
      <select aria-label="显示格式" value={format} onChange={event => setFormat(event.target.value)}><option value="plain">Plain text</option><option value="json">请求 JSON</option></select>
      <Button size="sm" onClick={() => void copy()}><Copy size={14} />复制</Button><Button size="sm" onClick={download} disabled={!entry}><Download size={14} />下载完整 JSON</Button></header>
    <p>这是 SDK 编码后、发往网关前的请求体。图像 Base64 在页面中折叠，可下载完整 JSON；认证请求头不会展示。{debugRequests
      ? '当前已开启请求调试落盘，历史请求按容量上限保存在本机调试目录。'
      : '当前未开启请求调试落盘，仅保留本次运行内存中的最近请求；如需持久保存可在 backend/ui.config.toml 开启 debugRequests = true。'}</p>
    <p className="diagnostic-status" role="status">{status}</p><pre>{body}</pre>
  </main>;
}
createRoot(document.getElementById('root')!).render(<RequestViewer />);
