'use strict';
// the agent tab: threads of this repo's T3 project, read and sent over t3.cjs. a message can carry
// the frame or comment it is about, as text the agent can act on plus the still or crop as an image

const fs = require('fs');
const os = require('os');
const path = require('path');

const MESSAGE_TYPES = new Set(['user_message', 'assistant_message']);
const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

// the hyperframes skills live in the user's claude skills folder. threads get pointed at them only
// when a message asks for it, so code work elsewhere doesn't carry them
const SKILLS_DIR = process.env.STUDIO_SKILLS_DIR || path.join(os.homedir(), '.claude', 'skills');
function skillDirs() {
  try {
    return fs.readdirSync(SKILLS_DIR).filter((d) => /^hyperframes/.test(d) && fs.existsSync(path.join(SKILLS_DIR, d, 'SKILL.md')));
  } catch (_) {
    return [];
  }
}

function makeAgent({ t3, repo, capturesDir, frameById, comments }) {
  let projectId = null;

  async function project() {
    if (projectId) return projectId;
    for (let cursor = 0; cursor !== undefined && cursor !== null; ) {
      const page = await t3.call('t3_project_list', { limit: 100, cursor });
      const hit = (page.projects || []).find((p) => norm(p.workspaceRoot) === norm(repo));
      if (hit) return (projectId = hit.id);
      cursor = page.nextCursor;
      if (!(page.projects || []).length) break;
    }
    throw new Error(`no T3 project has ${repo} as its folder, add it in T3 first`);
  }

  // thread links point at app.t3.codes (/threads/<env>/<thread>), the local web app has the same
  // route without the prefix
  const localLink = (link) => {
    const m = /\/threads\/([^/]+)\/([^/?#]+)/.exec(link || '');
    return m ? `${t3.origin()}/${m[1]}/${m[2]}` : null;
  };

  const brief = (t) => ({ id: t.threadId, title: t.title, status: t.status, updatedAt: t.updatedAt, link: localLink(t.link), settled: Boolean(t.settled) });

  async function threads() {
    const r = await t3.call('t3_thread_list', { projectId: await project(), limit: 25 });
    return (r.threads || []).map(brief);
  }

  async function read(threadId) {
    const r = await t3.call('t3_thread_read', { threadId, view: 'messages', limit: 40, maxCharsPerItem: 8000 });
    const items = (r.items || [])
      .filter((i) => MESSAGE_TYPES.has(i.type) && i.text)
      .sort((a, b) => a.position - b.position)
      .map((i) => ({ id: i.itemId, by: i.type === 'user_message' ? 'you' : 'agent', text: i.text, cut: Boolean(i.textTruncated), at: i.updatedAt, status: i.status }));
    return { thread: r.thread ? brief(r.thread) : { id: threadId }, items };
  }

  function frameLines(f) {
    const v = f.view || {};
    const where = f.file ? `file ${f.file.source}/${f.file.path}` : `${v.route || ''}${v.section ? '/' + v.section : ''}`;
    return [`Studio frame "${f.title}" (id ${f.id}, ${where}, scenario ${f.scenario}, ${f.w}x${f.h}).`, `The setsu-studio mcp can look at it: capture_frame {"frameId":"${f.id}"}.`];
  }

  // a mockup or promo's own doc. checked on every send, an agent may have started it since the frames were built
  function docLines(f) {
    const d = f && f.file && f.file.doc;
    if (!d) return [];
    const spec = path.join(__dirname, '..', 'piece-docs.md').replace(/\\/g, '/');
    if (fs.existsSync(d.path)) return [`This piece has its own doc, ${d.path}. Read it before changing anything: the user's feedback so far, the style and what it has to keep. Add new feedback, decisions and gotchas to it as you go, the way ${spec} says.`];
    return [`This piece has no doc yet. Once there is feedback or a decision worth keeping, start ${d.path} the way ${spec} says.`];
  }

  // the text of a message plus what it points at. a comment brings its own prompt (element, source,
  // css), a bare frame its id so the agent can capture or drive it
  async function compose({ text, frameId, commentId, shot, extra, skills }) {
    const parts = [String(text || '').trim()];
    const files = [];
    const c = commentId ? comments.get(commentId) : null;
    if (c) {
      parts[0] = comments.promptFor(c, frameById(c.frameId));
      if (text && text.trim() && text.trim() !== c.text) parts.unshift(text.trim());
      if (c.crop && fs.existsSync(c.crop)) files.push({ file: c.crop, name: `comment-${c.id}.png` });
    }
    const f = !c && frameId ? frameById(frameId) : null;
    if (f) parts.push('', ...frameLines(f));
    if (extra) parts.push('', String(extra));
    if (f && f.file) parts.push(`The file is ${f.file.path} in the folder the studio lists as ${f.file.source}. Keep the animation on a paused gsap timeline (window.__timelines, or gsap calls the page runs) so the studio's motion editor can play it and move its tweens. Write it the way ${path.join(__dirname, '..', 'motion-authoring.md').replace(/\\/g, '/')} describes, so it stays easy to edit by hand.`);
    const docOf = c ? frameById(c.frameId) : f;
    if (docOf && docOf.file) parts.push('', ...docLines(docOf));
    const dirs = skills ? skillDirs() : [];
    if (dirs.length) parts.push('', `Use the hyperframes skills for this: read ${path.join(SKILLS_DIR, dirs.includes('hyperframes') ? 'hyperframes' : dirs[0], 'SKILL.md').replace(/\\/g, '/')} first, the others next to it (${dirs.filter((d) => d !== 'hyperframes').join(', ')}) when the task needs them.`);
    const still = path.join(capturesDir, `${(c ? c.frameId : frameId) || ''}.png`);
    if (shot && (c || f) && fs.existsSync(still)) files.push({ file: still, name: `${c ? c.frameId : frameId}.png` });
    const attachments = [];
    for (const x of files) attachments.push(await t3.upload(fs.readFileSync(x.file), x.name, 'image/png'));
    return { message: parts.join('\n').trim(), attachments };
  }

  // no thread: a new one in this project, titled by T3 from the message
  async function send({ threadId, text, frameId, commentId, shot, extra, skills }) {
    const { message, attachments } = await compose({ text, frameId, commentId, shot, extra, skills });
    if (!message) throw new Error('nothing to send');
    if (!threadId) {
      const title = message.split('\n')[0].slice(0, 60);
      const modelSelection = await lastModel();
      const r = await t3.call('t3_thread_launch', { projectId: await project(), title, generateTitle: true, message, ...(modelSelection ? { modelSelection } : {}), ...(attachments.length ? { attachments } : {}) });
      const id = r.threadId || (r.thread && r.thread.threadId) || r.id;
      if (commentId && id) comments.update(commentId, { thread: id });
      return { threadId: id };
    }
    if (attachments.length) await t3.call('t3_thread_send_attachments', { threadId, message, attachments });
    else await t3.call('t3_thread_send', { threadId, message, mode: 'auto' });
    if (commentId) comments.update(commentId, { thread: threadId });
    return { threadId };
  }

  // a project without a default model needs one per launch, the newest top level thread's is the
  // closest thing to what the user picks in T3
  async function lastModel() {
    const r = await t3.call('t3_thread_list', { projectId: await project(), limit: 10 });
    const t = (r.threads || []).find((x) => !x.parentThreadId && x.model && x.providerInstanceId);
    return t ? { instanceId: t.providerInstanceId, model: t.model } : null;
  }

  const interrupt = (threadId) => t3.call('t3_thread_interrupt', { threadId });

  return { threads, read, send, interrupt, localLink, skills: skillDirs };
}

module.exports = { makeAgent };
