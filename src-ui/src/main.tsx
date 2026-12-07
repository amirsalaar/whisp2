import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

async function mount() {
  const root = createRoot(document.getElementById('root')!)
  if (import.meta.env.DEV) {
    const { DevDataHarness, shouldUseDevHarness } = await import(
      './dev/DevDataHarness'
    )
    if (shouldUseDevHarness()) {
      root.render(
        <StrictMode>
          <DevDataHarness />
        </StrictMode>,
      )
      return
    }
  }
  root.render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}

void mount()
