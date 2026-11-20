import React from 'react'
import { createRoot } from 'react-dom/client'
import { motion, useReducedMotion } from 'motion/react'
import { Steps, ToolRow, UserMessageBubble } from '../src/renderer/chat-elements.tsx'
import icon from './assets/icon.png'
import teamUpdate from './assets/team-update.txt?raw'
import teamUpdateUrl from './assets/team-update.txt?url&no-inline'
import './style.css'

const fileTypes = [
  { name: 'PDF', extension: 'PDF', color: 'pdf' },
  { name: 'Word', extension: 'DOCX', color: 'word' },
  { name: 'Excel', extension: 'XLSX', color: 'excel' },
  { name: 'PowerPoint', extension: 'PPTX', color: 'powerpoint' }
]
const examples = [
  {
    id: 'files',
    title: 'Ask about a file.',
    description: 'Drop in a PDF, Word document, Excel spreadsheet or PowerPoint deck. Ask for a detail or a quick summary. Inhouse reads the file on your Mac.',
    artwork: <ul className="file-types" aria-label="Supported document types">
      {fileTypes.map(({ name, extension, color }) => <li key={name}>
        <span className={`file-icon file-icon-${color}`} aria-hidden="true">{extension}</span>
        <span>{name}</span>
      </li>)}
    </ul>,
    prompt: 'What time does the office close on Friday?',
    files: ['Office hours.pdf'],
    tools: [{ kind: 'tool', id: 'example-read', name: 'read', args: { path: 'Office hours.pdf' }, status: 'done' }],
    reply: <>The office closes at <strong>3 pm</strong> on Friday.</>
  },
  {
    id: 'research',
    title: 'Look something up.',
    description: 'Turn on Search to look up a topic or find an official guide. Inhouse gives you a short answer and links you can open to check the details.',
    artwork: <div className="research-art" aria-hidden="true"><span className="research-icon" /></div>,
    prompt: 'Find Apple’s guide to sharing a calendar on a Mac.',
    files: [],
    tools: [{ kind: 'tool', id: 'example-search', name: 'search', args: { query: 'Apple Support share calendars on Mac' }, status: 'done' }],
    reply: <>Apple’s guide shows how to invite people and set who can edit the calendar.</>,
    link: { href: 'https://support.apple.com/guide/calendar/share-calendars-icl32362/mac', title: 'Share calendars on Mac', source: 'Apple Support' }
  },
  {
    id: 'compare',
    title: 'Spot what changed.',
    description: 'Attach two versions of a document and ask what changed. Inhouse compares both files on your Mac and points out the differences.',
    artwork: <div className="document-pair" aria-hidden="true">
      <span className="file-icon file-icon-word">V1</span>
      <span className="document-pair-arrow">→</span>
      <span className="file-icon file-icon-word">V2</span>
    </div>,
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
    title: 'Save a draft from rough notes.',
    description: 'Paste a few notes and ask Inhouse to write a short update. It can save the draft in the folder you choose so you can open it, review it, and send it yourself.',
    artwork: <div className="document-pair" aria-hidden="true">
      <span className="file-icon file-icon-notes">Notes</span>
      <span className="document-pair-arrow">→</span>
      <span className="file-icon file-icon-draft">TXT</span>
    </div>,
    prompt: 'Write a short team update and save it in my folder.\nNotes: New starters arrive Monday. Clear the shared desks by Friday.',
    files: [],
    tools: [{ kind: 'tool', id: 'example-save', name: 'write', args: { path: 'team-update.txt' }, status: 'done' }],
    reply: <span className="whitespace-pre-line">{teamUpdate.trim()}</span>,
    savedFileUrl: teamUpdateUrl
  }
]
const questions = [
  ['Will it work on my Mac?', 'Inhouse is for Macs with Apple Silicon. Open the Apple menu and choose About This Mac. Look for an Apple M-series chip.'],
  ['Where do my documents go?', 'You choose the files or folder Inhouse can read. Its AI reads those documents and writes replies on your Mac. If it searches the web, the search query goes online. You can switch off Search in the message box.'],
  ['What happens on the first launch?', 'Inhouse downloads the model that powers your assistant. Allow about 3–7 GB for the download. After that you can work with local documents offline, without an account.']
]
const github = 'https://github.com/Chris4496/inhouse'

const exampleTextReveal = {
  waiting: { opacity: 0.35, y: 16 },
  visible: { opacity: 1, y: 0, transition: { duration: 0.55, ease: 'easeOut' } }
}
const exampleGraphicReveal = {
  waiting: { opacity: 0.25, y: 24 },
  visible: { opacity: 1, y: 0, transition: { delay: 0.1, duration: 0.6, ease: 'easeOut' } }
}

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

function UseCases() {
  const reduced = useReducedMotion()
  const scrollReveal = {
    initial: reduced ? false : 'waiting',
    whileInView: reduced ? undefined : 'visible',
    viewport: { once: true, amount: 0.25 }
  }
  return <section id="examples" aria-labelledby="uses-title" className="border-t border-ink/20 pt-12 pb-12 sm:pt-14 sm:pb-20">
    <h2 id="uses-title" className="text-balance text-center font-display text-[clamp(2rem,4.6vw,3rem)] leading-tight tracking-tight">
      <span className="use-case-highlight">Everyday work</span> you can do <em className="text-[#466047] whitespace-nowrap">on your Mac</em>
    </h2>
    <div className="mx-auto mt-16 max-w-6xl divide-y divide-ink/10 sm:mt-18">
      {examples.map(example => (
        <article key={example.id}
          className="group grid items-center gap-7 py-14 first:pt-0 last:pb-0 md:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)] md:gap-12 md:py-20 md:even:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] lg:gap-22 lg:py-24">
          <motion.div {...scrollReveal} variants={exampleTextReveal} className="md:col-start-2 md:row-start-1 md:group-even:col-start-1">
            <h3 className="max-w-[22ch] text-balance font-display text-3xl leading-tight tracking-tight sm:text-4xl lg:text-5xl">{example.title}</h3>
            <p className="mt-4 max-w-[43ch] leading-relaxed text-[#47564b] sm:text-lg">{example.description}</p>
          </motion.div>
          <motion.div {...scrollReveal} variants={exampleGraphicReveal} className={`example-stage example-stage-${example.id} md:col-start-1 md:row-start-1 md:group-even:col-start-2`}>
            {example.artwork}
            <div className="example-conversation-slot">
              <ExampleConversation example={example} />
              {/* The expanded copy reserves space at the current width. */}
              <div className="invisible" inert>
                <ExampleConversation example={example} />
              </div>
            </div>
          </motion.div>
        </article>
      ))}
    </div>
  </section>
}

function App() {
  return <div className="mx-auto max-w-7xl px-5 sm:px-10 lg:px-16">
    <header className="flex items-center justify-between gap-3 pt-4 sm:pt-5">
      <div className="flex items-center gap-2.5">
        <img src={icon} width="36" height="36" alt="" />
        <span className="font-display text-2xl tracking-tight">Inhouse</span>
      </div>
      <a href={`${github}/releases`} target="_blank" rel="noopener noreferrer"
        className="my-1 mr-2 inline-flex min-h-11 items-center text-lg text-neutral-600 underline underline-offset-4 hover:text-neutral-800 sm:mr-4">
        Download
      </a>
    </header>
    <main><section className="hero text-center">
      <div><h1 className="hero-title font-display">Your paperwork.<br/>Your <em>private assistant.</em></h1><p className="hero-copy mx-auto my-5 max-w-[50ch] leading-relaxed">Inhouse runs its AI on your Mac, so you can summarise notes, compare files and draft emails without uploading your documents. Just choose a file and ask.</p><a href={github} target="_blank" rel="noopener noreferrer" className="inline-flex rounded-full bg-[#e2eeac] px-6 py-3 font-semibold text-ink hover:bg-white">View on GitHub ↗</a><p className="mt-3 text-sm text-[#d3ddc9]">Early release for Apple Silicon Macs</p></div>
      </section><UseCases/>
      <section id="questions" className="grid gap-5 border-t border-ink/20 py-10 sm:py-14 md:grid-cols-[1fr_1.6fr]"><h2 className="font-display text-3xl tracking-tight">Before you begin</h2><div>{questions.map(([q,a]) => <details key={q} className="border-b border-ink/20"><summary className="cursor-pointer py-4 font-medium">{q}</summary><p className="max-w-prose pb-5">{a}</p></details>)}</div></section>
    </main><footer className="flex justify-between border-t border-ink/20 py-6"><span className="font-display">Inhouse</span><a href={github} className="text-sm underline">Project on GitHub ↗</a></footer>
  </div>
}

createRoot(document.getElementById('root')).render(<App/>)
