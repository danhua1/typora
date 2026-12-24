import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { AppInfo } from './shared/desktop-api';
import './styles.css';

function App() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    window.desktop.getAppInfo().then(
      (value) => { if (active) setInfo(value); },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, []);

  return (
    <div className="desktop-shell">
      <aside className="sidebar" aria-label="文件侧边栏">
        <div className="brand"><span className="brand-mark" aria-hidden="true">墨</span><div>墨页<small>留一页，给想法。</small></div></div>
        <div className="section-heading">文件空间<span className="stage-tag">基础版</span></div>
        <div className="folder-empty">
          <span className="folder-icon" aria-hidden="true">▱</span>
          <p>还没有打开文件夹</p>
          <span>文件管理将在后续版本接入</span>
          <button disabled title="尚未实现文件夹访问">打开文件夹 · 尚未实现</button>
        </div>
        <div className="sidebar-note">本地写作，从一张白纸开始。<br />当前仅提供桌面布局预览。</div>
      </aside>
      <div className="workspace">
        <header className="topbar" aria-label="文档工具栏">
          <div className="document-label"><span className="document-dot" />未打开文档</div>
          <span className="preview-label">布局预览 · 不可编辑</span>
        </header>
        <main className="writing-area" aria-label="编辑区预览">
          <article className="paper">
            <span className="eyebrow">一个安静的写作空间</span>
            <h1>让想法，慢慢成文。</h1>
            <p className="intro">把注意力留给文字，<br />把纷杂留在这一页之外。</p>
            <hr />
            <h2>你好，欢迎来到墨页</h2>
            <p>这是 Markdown 写作工具的桌面外壳。左侧是文件空间，中间留给正文，底部显示当前状态。</p>
            <div className="notice"><span className="notice-line" aria-hidden="true" /><p>当前尚不能打开、编辑或保存文件。<br />文件管理、编辑器与写作工具将在后续任务实现。</p></div>
            <p className="closing">此处是静态排版示意，不是已打开的 Markdown 文档。</p>
          </article>
        </main>
        <footer className="statusbar" aria-label="状态栏">
          <span role="status" data-testid="desktop-status"><i className={failed ? 'status-dot error' : 'status-dot'} />{failed ? '桌面连接失败' : info ? '桌面外壳已就绪' : '正在连接桌面…'}</span>
          <span>{info ? `Electron ${info.electron}` : '墨页'}<span className="status-divider">·</span>尚无文档</span>
        </footer>
      </div>
    </div>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('缺少应用根节点');
createRoot(root).render(<StrictMode><App /></StrictMode>);
