import { createRoot } from 'react-dom/client';
import App from './app/App';
import '../styles.css';
import { initializeTheme } from './app/theme';

initializeTheme();

createRoot(document.getElementById('root')!).render(<App />);
