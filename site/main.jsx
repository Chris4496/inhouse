import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowDown, ArrowUpRight, Download, FileText, Files, Globe, PenLine, LockKeyhole, Plus, Menu, X } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import '@fontsource-variable/dm-sans/index.css'
import '@fontsource/instrument-serif/latin-400.css'
import '@fontsource/instrument-serif/latin-400-italic.css'
import { Steps, ToolRow, UserMessageBubble } from '../src/renderer/chat-elements.tsx'
import icon from './assets/icon.png'
import teamUpdate from './assets/team-update.txt?raw'
import teamUpdateUrl from './assets/team-update.txt?url&no-inline'
import './style.css'

const examples = [
  {
    id: 'files',
    title: 'Ask about a file',
    description: 'Drop in a PDF, Word document, Excel spreadsheet or PowerPoint deck. Ask for a detail or a quick summary. Inhouse reads the file on your computer.',
    prompt: 'What time does the office close on Friday?',
    files: ['Office hours.pdf'],
    tools: [{ kind: 'tool', id: 'example-read', name: 'read', args: { path: 'Office hours.pdf' }, status: 'done' }],
    reply: <>The office closes at <strong>3 pm</strong> on Friday.</>
  },
  {
    id: 'research',
    title: 'Search the web',
    description: 'Click Local only to enable web access and look up a topic or find an official guide. Inhouse gives you a short answer and links you can open to check the details.',
    prompt: 'Find Apple’s guide to sharing a calendar on a Mac.',
    files: [],
    tools: [{ kind: 'tool', id: 'example-search', name: 'search', args: { query: 'Apple Support share calendars on Mac' }, status: 'done' }],
    reply: <>Apple’s guide shows how to invite people and set who can edit the calendar.</>,
    link: { href: 'https://support.apple.com/guide/calendar/share-calendars-icl32362/mac', title: 'Share calendars on Mac', source: 'Apple Support' }
  },
  {
    id: 'compare',
    title: 'Compare versions',
    description: 'Attach two versions of a document and ask what changed. Inhouse compares both files on your computer and points out the differences.',
    prompt: 'What changed between these two agendas?',
    files: ['Agenda v1.docx', 'Agenda v2.docx'],
    tools: [
      { kind: 'tool', id: 'example-read-v1', name: 'read', args: { path: 'Agenda v1.docx' }, status: 'done' },
      { kind: 'tool', id: 'example-read-v2', name: 'read', args: { path: 'Agenda v2.docx' }, status: 'done' }
    ],
    reply: <>The meeting moved from <strong>10 am to 11 am</strong>, and the new agenda adds a budget discussion.</>
  },
  {
    id: 'draft',
    title: 'Draft an update',
    description: 'Paste a few notes and ask Inhouse to write a short update. It can save the draft in the folder you choose so you can open it, review it, and send it yourself.',
    prompt: 'Write a short team update and save it in my folder.\nNotes: New starters arrive Monday. Clear the shared desks by Friday.',
    files: [],
    tools: [{ kind: 'tool', id: 'example-save', name: 'write', args: { path: 'team-update.txt' }, status: 'done' }],
    reply: <span className="whitespace-pre-line">{teamUpdate.trim()}</span>,
    savedFileUrl: teamUpdateUrl
  }
]

function ExampleConversation({ example }) {
  const { prompt, files, tools, reply, link, savedFileUrl } = example
  return (
    <figure className="example-conversation">
      <figcaption>Example conversation</figcaption>
      <div className="flex min-w-0 flex-col gap-3">
        <div className="flex max-w-[85%] min-w-0 flex-col self-end">
          <span className="sr-only">You ask:</span>
          <UserMessageBubble text={prompt} files={files} />
        </div>
        <Steps folded defaultOpen label={`Used ${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}`}>
          {tools.map(tool => <ToolRow key={tool.id} item={tool}
            onOpenFile={savedFileUrl ? () => window.open(savedFileUrl, '_blank', 'noopener,noreferrer') : undefined} />)}
        </Steps>
        <div className="min-w-0">
          <p><span className="sr-only">Inhouse replies: </span>{reply}</p>
          {link && (
            <p className="mt-2">
              <a className="text-accent underline underline-offset-2" href={link.href} target="_blank" rel="noopener noreferrer">{link.title}</a>
              <span className="text-muted"> · {link.source}</span>
            </p>
          )}
        </div>
      </div>
    </figure>
  )
}

const github = 'https://github.com/Chris4496/inhouse'
const questions = [
  ['Will Inhouse run on my computer?', 'Inhouse supports Apple Silicon Macs and 64-bit Windows PCs (x64) with at least 8 GB of memory. On a Mac, check About This Mac for an Apple M-series chip.'],
  ['How do I install it?', <>Choose the .dmg for Mac or the .exe for Windows on the <a href={github + '/releases'}>releases page</a>. Check the publisher and release notes, then follow the <a href={github + '#install'}>installation guide</a> for your operating system.</>],
  ['What happens the first time I open it?', 'Inhouse chooses a model based on your available memory and downloads it to your computer. Allow about 3–7 GB for the download. You can then work with local files offline.'],
  ['Which files can I use?', 'Attach PDFs, Word documents, Excel spreadsheets, or PowerPoint presentations. Inhouse can read scanned pages locally and create Word reports, Excel workbooks, slide decks and PDFs.'],
  ['How do updates work?', 'In signed releases, you can check for updates in Settings or opt into automatic checks and downloads from GitHub. You decide when to restart and install.'],
  ['Do I need an account?', 'No. You can start a chat without signing in or providing an API key.']
]

function Brand() {
  return <a className="brand" href="#home"><img src={icon} alt="" width="38" height="38" />Inhouse</a>
}

function Header() {
  const [open, setOpen] = useState(false)
  return <header onKeyDown={event => {
    if (event.key === 'Escape') setOpen(false)
  }}>
    <Brand />
    <nav id="navigation" className={open ? 'open' : ''} onClick={() => setOpen(false)}>
      <a href="#examples">Features</a>
      <a href="#privacy">Privacy</a>
      <a href="#questions">FAQ</a>
    </nav>
    <a className="github" href={github}>GitHub <ArrowUpRight size={17} /></a>
    <button className="menu" aria-expanded={open} aria-controls="navigation" aria-label="Toggle navigation"
      onClick={() => setOpen(!open)}>{open ? <X /> : <Menu />}</button>
  </header>
}

function Hero() {
  const reduced = useReducedMotion()
  return <section id="home">
    <Header />
    <motion.div className="intro" initial={reduced ? false : { opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }} transition={{ duration: .65, ease: 'easeOut' }}>
      <h1>Your private AI,<br /><em>right at home.</em></h1>
      <p>Summarise documents, compare files and draft emails with an AI assistant that runs on your computer.</p>
      <div className="actions">
        <a className="pill primary" href={github + '/releases'}><Download size={19} />Download Inhouse</a>
        <a className="pill secondary" href="#examples">See how it works <ArrowDown size={17} /></a>
      </div>
      <small>For macOS and Windows</small>
    </motion.div>
  </section>
}

const icons = { files: FileText, research: Globe, compare: Files, draft: PenLine }

function UseCases() {
  const [active, setActive] = useState(examples[0])
  return <section className="wrap split" id="examples">
    <div>
      <h2>Everyday office work,<br /><em>in one chat.</em></h2>
      {examples.map(example => {
        const Icon = icons[example.id]
        return <button key={example.id} className="choice" aria-pressed={active === example}
          aria-controls="conversation" onClick={() => setActive(example)}>
          <Icon size={21} />{example.title}
        </button>
      })}
    </div>
    <div id="conversation" aria-live="polite">
      {/* Reserve the tallest expanded chat and caption at the current width. */}
      {examples.map(example => <React.Fragment key={`measure-${example.id}`}>
        <div className="invisible" inert>
          <ExampleConversation example={example} />
        </div>
        <p className="invisible" inert>{example.description}</p>
      </React.Fragment>)}
      <ExampleConversation key={active.id} example={active} />
      <p>{active.description}</p>
    </div>
  </section>
}

function App() {
  return <>
    <main>
      <Hero />
      <UseCases />
      <section id="privacy">
        <LockKeyhole size={32} strokeWidth={1.5} />
        <h2>Your files stay <em>in house.</em></h2>
        <p>You choose the folder and attachments Inhouse can read. The AI runs locally, so you can work offline after the first download. Web access is off by default. If you enable it, search queries may include details from your files. Inhouse remembers your choice.</p>
      </section>
      <section className="wrap split" id="questions">
        <h2>Before you begin</h2>
        <div>{questions.map(([question, answer]) =>
          <details key={question}>
            <summary>{question}<Plus size={20} /></summary>
            <p>{answer}</p>
          </details>
        )}</div>
      </section>
    </main>
    <footer className="wrap">
      <Brand />
      <a href={github + '/releases'}>Download</a>
      <a href={github}>GitHub ↗</a>
    </footer>
  </>
}

createRoot(document.getElementById('root')).render(<App />)
