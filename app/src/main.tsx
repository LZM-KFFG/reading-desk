import './polyfills'   // 必须最先执行：给老手机补齐 pdf.js / foliate 依赖的新 API
import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import './styles.css'

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
