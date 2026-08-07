/**
 * Wellfound Auto-Apply — personal data loaded from .env
 * =====================================
 * HOW TO USE:
 * 1. Log in to wellfound.com, open https://wellfound.com/jobs
 *    and set your search filters (role, location, remote, etc.).
 * 2. Open DevTools console (F12 → Console), paste this whole file, press Enter.
 * 3. It runs in DRY_RUN mode first: it fills everything but does NOT press Send.
 *    Watch one or two applications, then re-run with DRY_RUN = false to actually apply.
 *
 * NOTES:
 * - Wellfound changes its HTML often; button/field lookup is text-based to survive
 *   that, but if it stops finding things, update the SELECTORS section.
 * - Optional: put a Google Gemini API key in CONFIG.geminiKey and any question the
 *   built-in answer bank can't match gets answered by Gemini using your CV.
 * - Auto-applying may violate Wellfound's ToS and can get an account rate-limited
 *   or banned — the delays below are deliberately human-ish. Use at your own risk.
 */
(async function wellfoundAutoApply() {
  'use strict';

  // Personal data is injected by the runner from .env (window.__APPLY_CONFIG); nothing PII is hard-coded here.
  const __CFG = (typeof window !== 'undefined' && window.__APPLY_CONFIG) || {};

  // ======================= CONFIG =======================
  const CONFIG = {
    DRY_RUN: true,             // true = fill forms but never click Send. Flip to false when ready.
    MAX_APPLICATIONS: 3,       // per-run cap (runner overrides; keep tiny to avoid account limits)
    // High volume got the account restricted — stay slow. ~3–7 min between applies.
    MIN_DELAY_MS: 180000,
    MAX_DELAY_MS: 420000,
    geminiKey: __CFG.geminiKey || '',   // optional: Gemini API key for unmatched questions

    // Job titles to apply to (case-insensitive substring match on the job title)
    TITLE_KEYWORDS: [
      'full stack', 'fullstack', 'full-stack', 'mern', 'backend', 'back end',
      'frontend', 'front end', 'software engineer', 'software developer',
      'web developer', 'ai engineer', 'ai developer', 'ml engineer',
      'react', 'node', 'javascript', 'typescript', 'python', 'mobile',
      'react native', 'sde', 'member of technical staff',
    ],
    // Skip jobs whose title contains any of these
    TITLE_BLOCKLIST: [
      'senior', 'principal', 'director', 'manager', 'lead', 'devops',
      'data engineer', 'qa', 'test', 'intern', 'designer', 'sales', 'marketing',
      'teacher', 'trainer', 'tutor', 'instructor', 'coach',
      '.net', 'c#', 'php', 'ruby', 'golang', 'ios', 'android native', 'flutter',
    ],
    // Only apply to remote jobs (skip onsite / hybrid-only)
    REMOTE_ONLY: true,
    // When true: ignore TITLE_KEYWORDS / TITLE_BLOCKLIST — apply to every remote job,
    // sorted newest-posted first.
    APPLY_ALL_REMOTE: true,
  };

  // ======================= CV DATA (from .env via the runner) =======================
  const CV = __CFG.CV || {
    name: '', email: '', phone: '', location: '', currentRole: '', company: '', education: '',
    yearsOfExperience: '', skills: '', highlights: ['', '', '', '', ''], noticePeriod: '',
    currentCTC: '', expectedCTC: '', currentSalary: '', expectedSalary: '', dob: '', gender: '',
    workAuth: '', github: '', linkedin: '', portfolio: '', links: '', remoteOk: '', relocate: '', startDate: '',
  };

  // ============== QUESTION → ANSWER BANK ==============
  // First pattern that matches the question text wins. Answers come from the CV above.
  const QA_BANK = [
    [/company name|current (company|employer)|organi[sz]ation/i, CV.company], // before /name/ so "company name" isn't caught as a person's name
    [/years? of (work |professional )?experience|how (long|many years)/i,
      `I have ${CV.yearsOfExperience}. Hands-on with ${CV.skills.split(',').slice(0, 8).join(',')} and more.`],
    [/notice period|when can you (start|join)|start date|joining/i,
      `${CV.startDate}`],
    [/current .{0,15}(ctc|salary|compensation)/i, CV.currentSalary],
    [/(expected|desired) .{0,15}(ctc|salary|compensation|pay)|salary expectation/i, CV.expectedSalary],
    [/remote|work from home|wfh/i, CV.remoteOk],
    [/reloc|move to|shift to|based out of|work from (our )?office|on-?site/i, CV.relocate],
    [/visa|sponsorship|work authorization|legally authorized|right to work|citizen/i, CV.workAuth],
    [/where are you (based|located)|current location|city/i, CV.location],
    [/linkedin|github|portfolio|website|link/i, CV.links],
    [/why (do you want|are you interested|this role|this company|us|join)/i,
      `I ship production features end to end. ${CV.highlights[0] || ''}. This role matches my stack directly, and I want to keep building products with real ownership.`],
    [/tell (us|me) about yourself|introduce yourself|about you/i,
      `I'm ${CV.name}, ${CV.currentRole}. ${CV.highlights[0] || ''}. Previously: ${CV.highlights[2] || ''}. ${CV.highlights[3] || ''}.`],
    [/(biggest|proudest|favorite) (project|achievement|accomplishment)|worked on/i,
      `${CV.highlights[0] || ''}. I owned it end to end, from architecture through deployment and CI/CD.`],
    [/react|frontend|front-end/i,
      `Strong frontend experience: React.js, Next.js, Redux, TypeScript and Tailwind CSS, plus React Native for cross-platform mobile apps.`],
    [/node|backend|back-end|api/i,
      `I build production backends daily: Node.js/Express and Python/FastAPI, REST + GraphQL, WebSockets, MongoDB/PostgreSQL/Redis, on cloud with Docker and CI/CD.`],
    [/\b(ai|llm|ml|machine learning|genai|langchain)\b/i,
      `AI is a core focus: production GenAI agents, RAG pipelines, prompt engineering, tool calling, MCP and multi-agent systems.`],
    [/education|degree|university|college/i, CV.education],
    [/phone|contact number|mobile/i, CV.phone],
    [/e-?mail/i, CV.email],
    [/your name|full name|\bname\b/i, CV.name],
  ];

  const GENERIC_ANSWER =
    `I'm ${CV.name}, ${CV.currentRole}. Happy to elaborate in an interview — key highlights: ` +
    CV.highlights.slice(0, 2).join('; ') + '.';

  // ============== COVER LETTER (company + title + JD aware) ==============
  const PROJECTS = Array.isArray(__CFG.projects) ? __CFG.projects : [];

  function scrapeJobDescription(scope) {
    const root = scope || document;
    const selectors = [
      '[data-test="JobDescription"]',
      '[class*="jobDescription" i]',
      '[class*="JobDescription" i]',
      'article',
      '[class*="description" i]',
    ];
    for (const sel of selectors) {
      const el = root.querySelector(sel);
      const text = (el?.innerText || '').trim();
      // Ignore feed chrome like "See jobs best suited to your profile first"
      if (text.length > 120 && !/^see jobs best suited/i.test(text)) return text.slice(0, 2500);
    }
    const body = (root.innerText || document.body?.innerText || '');
    const m = body.match(/About the (?:job|role)\s*([\s\S]{80,1800})/i);
    if (m) return m[1].trim();
    // Last resort: strip known chrome lines
    return body
      .split('\n')
      .filter((l) => l.trim().length > 40 && !/see jobs best suited|ready to interview|applications/i.test(l))
      .join('\n')
      .slice(0, 1800)
      .trim();
  }

  function clickLikeHuman(el) {
    if (!el) return;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    try { el.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    const opts = { bubbles: true, cancelable: true, view: window, buttons: 1, clientX: 5, clientY: 5 };
    for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
      el.dispatchEvent(new Ctor(type, opts));
    }
    // React 17+ often listens on root — native click() as final fallback
    try { el.click(); } catch (e) { /* ignore */ }
  }

  function projectKey(p) {
    return (p.url || p.title || '').toLowerCase();
  }

  function pickProjects(title, jd) {
    const hay = `${title || ''} ${jd || ''}`.toLowerCase();
    const scored = PROJECTS.map((p) => {
      const hits = (p.tags || []).filter((t) => hay.includes(t.toLowerCase())).length;
      // Prefer flagship resume projects when the JD is generic
      const boost = /opentools|chatomni|coshot|pobo/i.test(p.title) ? 0.5 : 0;
      return { p, score: hits + boost };
    }).sort((a, b) => b.score - a.score);

    const picked = [];
    const seen = new Set();
    for (const { p, score } of scored) {
      const key = projectKey(p);
      if (!key || seen.has(key)) continue;
      if (score > 0 || picked.length < 3) {
        picked.push(p);
        seen.add(key);
      }
      if (picked.length >= 5) break;
    }
    // Prefer OpenTools + ChatOmni as anchors for most engineering roles
    for (const must of PROJECTS.filter((p) => /opentools|chatomni/i.test(p.title))) {
      if (picked.length >= 5) break;
      const key = projectKey(must);
      if (key && !seen.has(key)) { picked.push(must); seen.add(key); }
    }
    return picked.slice(0, 5);
  }

  function interestAngle(company, title, jd) {
    const hay = `${title || ''} ${jd || ''}`.toLowerCase();
    const co = company || 'your company';
    if (/\b(ai|llm|genai|generative|rag|machine learning|ml)\b/.test(hay)) {
      return `What particularly interests me about ${co} is the opportunity to build AI-powered products that solve real business problems. Your focus on intelligent, product-driven engineering strongly aligns with the AI platforms and automation workflows I ship in production.`;
    }
    if (/\b(wordpress|cms|elementor)\b/.test(hay)) {
      return `What particularly interests me about ${co} is the chance to combine solid full-stack engineering with CMS-driven product work. I've shipped many WordPress and custom-integration platforms, and this role maps closely to that experience.`;
    }
    if (/\b(shopify|e-?commerce|storefront)\b/.test(hay)) {
      return `What particularly interests me about ${co} is building high-quality commerce experiences end to end. I've delivered Shopify and full-stack storefronts where performance, UX, and integrations all matter.`;
    }
    if (/\b(backend|api|node|python|fastapi|spring|java)\b/.test(hay) && !/\bfrontend|react\b/.test(hay)) {
      return `What particularly interests me about ${co} is the focus on scalable backend systems and APIs. I enjoy designing production services, integrating third-party platforms, and keeping systems reliable under real traffic.`;
    }
    if (/\b(frontend|react|next\.?js|ui)\b/.test(hay) && !/\bbackend|full.?stack\b/.test(hay)) {
      return `What particularly interests me about ${co} is building polished, product-quality frontend experiences. I care about performance, clear UX, and shipping customer-facing interfaces that feel fast and intentional.`;
    }
    return `What particularly interests me about ${co} is the opportunity to own meaningful product work end to end. I enjoy building software that solves real business problems, and the ${title || 'role'} aligns closely with the full-stack and product engineering I do every day.`;
  }

  function stackBridge(title, jd) {
    const hay = `${title || ''} ${jd || ''}`.toLowerCase();
    const bits = [];
    if (/\b(java|spring|spring boot)\b/.test(hay)) {
      bits.push('While my primary backend expertise is in Node.js/Express.js/TypeScript, I am comfortable adapting to new stacks — including Spring Boot — using my background in REST/GraphQL API design, Docker, Terraform, and cloud deployments on AWS and Vercel.');
    }
    if (/\b(python|fastapi|django|flask)\b/.test(hay)) {
      bits.push('Alongside Node.js/Express, I can ramp quickly on Python-heavy backends using the same API design, auth, and cloud deployment practices I use in production.');
    }
    if (/\b(terraform|devops|ci\/?cd|infrastructure)\b/.test(hay)) {
      bits.push('I regularly ship Terraform-managed infrastructure and CI/CD pipelines (GitHub Actions / Azure) for zero-downtime releases on AWS and Vercel.');
    }
    if (/\b(wordpress|cms)\b/.test(hay)) {
      bits.push('In addition, I have hands-on experience with WordPress/CMS-driven applications and custom integrations alongside my primary Next.js/Express stack.');
    }
    if (/\b(ai|llm|rag|genai|openai|langchain)\b/.test(hay)) {
      bits.push('I have production experience integrating OpenAI, LangChain, and AI automation workflows — notably on OpenTools.ai for intelligent search and categorization.');
    }
    if (/\b(stripe|payment|subscription)\b/.test(hay)) {
      bits.push('I have shipped Stripe payments and subscription flows in production e-commerce and marketplace products.');
    }
    return bits.join(' ');
  }

  function contactBlock() {
    return `Best regards,

${CV.name}
Phone: ${CV.phone}
Email: ${CV.email}
LinkedIn: ${CV.linkedin}
GitHub: ${CV.github}
Portfolio: ${CV.portfolio}`;
  }

  function coverLetter(company, title, jd) {
    const co = (company || '').trim();
    const role = (title || 'Full Stack Developer').trim();
    const greeting = co ? `Dear ${co} Hiring Team,` : 'Dear Hiring Manager,';
    const atCompany = co ? ` at ${co}` : '';
    const projects = pickProjects(role, jd);
    // Only print URLs that came from portfolio — never invent resume links
    const projectLines = projects
      .map((p) => (p.url ? `${p.title} – ${p.blurb}\n${p.url}` : `${p.title} – ${p.blurb}`))
      .join('\n');
    const bridge = stackBridge(role, jd);
    const skills = (CV.skills || 'Next.js, React.js, TypeScript, Node.js, Express.js, GraphQL, REST APIs, Prisma, MongoDB, PostgreSQL, Docker, AWS')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 16)
      .join(', ');
    const years = CV.yearsOfExperience || '6+ years';

    return `${greeting}

I am excited to apply for the ${role} position${atCompany}.

${interestAngle(co, role, jd)}

I am a full-stack developer with ${years} of production experience designing, developing, and deploying scalable web applications using ${skills}. I work across the stack — from database schema design and REST/GraphQL APIs to UI optimization, auth (JWT, OAuth2, NextAuth), and CI/CD on AWS, Vercel, and Docker. I have a proven ability to work independently, make technical decisions, and deliver business-critical features at scale.

${bridge ? bridge + '\n\n' : ''}Relevant Projects

${projectLines}

I enjoy taking ownership of features from design through production, collaborating across engineering and product teams, and continuously learning new technologies. I believe my background in Next.js/Express full-stack development, AI-powered applications, and cloud-native systems would allow me to contribute effectively${co ? ` to ${co}` : ''}.

Thank you for considering my application. I would welcome the opportunity to discuss how my experience can contribute to your engineering team.

${contactBlock()}`;
  }

  async function coverLetterAsync(company, title, jd) {
    // Optional Gemini polish: rewrite only the "interest" paragraph using the real JD.
    let letter = coverLetter(company, title, jd);
    if (!CONFIG.geminiKey || !jd || jd.length < 80) return letter;
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${CONFIG.geminiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text:
              `Rewrite ONLY this one paragraph so it specifically references the company's product/mission from the job description. Keep 2-3 sentences, first person, professional, no markdown, no greeting.\n\nCompany: ${company}\nRole: ${title}\nJob description:\n${jd.slice(0, 1500)}\n\nParagraph to rewrite:\n${interestAngle(company, title, jd)}` }] }],
          }),
        }
      );
      const data = await res.json();
      const polished = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (polished && polished.length > 40 && polished.length < 700) {
        letter = letter.replace(interestAngle(company, title, jd), polished);
      }
    } catch (e) {
      log('  Gemini cover-letter polish skipped:', e.message);
    }
    return letter;
  }

  // ======================= HELPERS =======================
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const humanDelay = () => sleep(CONFIG.MIN_DELAY_MS + Math.random() * (CONFIG.MAX_DELAY_MS - CONFIG.MIN_DELAY_MS));
  const log = (...a) => console.log('%c[auto-apply]', 'color:#0a84ff;font-weight:bold', ...a);

  // React-controlled inputs ignore plain .value writes — use the native setter + input event.
  function setValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
                : el.tagName === 'SELECT' ? HTMLSelectElement.prototype
                : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function labelTextOf(el) {
    return (
      el.closest('label')?.textContent ||
      el.getAttribute('aria-label') ||
      el.getAttribute('placeholder') ||
      (el.id && document.querySelector(`label[for="${el.id}"]`)?.textContent) ||
      el.closest('div')?.previousElementSibling?.textContent ||
      el.parentElement?.textContent || ''
    ).trim();
  }

  function visible(el) {
    // getClientRects, not offsetParent — offsetParent is null for position:fixed
    // elements (modal footers), which made real Send buttons look invisible
    return el && el.getClientRects().length > 0 && !el.disabled;
  }

  // Job cards concatenate title + location + salary + "Posted 3 weeks ago" etc.
  // into one string — keep only the actual title part.
  function cleanTitle(raw) {
    return (raw || '')
      .replace(/\s+/g, ' ')
      .split(/remote only|on-?site|hybrid|₹|\$\d|€|posted \d|recruiter|•|\d+\s?(?:weeks?|days?|months?|hours?)\s?ago/i)[0]
      .replace(/\(?\s*remote\s*\)?$/i, '')
      .replace(/[\s\-–—|(,/]+$/g, '')
      .trim();
  }

  // Company name from the opened job pane. Falls back to '' (letter then says
  // "Hi there team" / "your team") rather than a wrong heading like "About the job".
  function getCompany() {
    // 2026 UI: the apply panel header reads "Apply to <Company>"
    const panelHeader = [...document.querySelectorAll('h1, h2, h3, div')]
      .map((e) => (e.children.length === 0 ? e.textContent.trim() : ''))
      .find((t) => /^apply to .{2,60}$/i.test(t));
    if (panelHeader) return panelHeader.replace(/^apply to /i, '').trim();
    const el =
      document.querySelector('a[href^="/company/"] h2') ||
      document.querySelector('[data-test="StartupHeader"] h1') ||
      document.querySelector('a[href^="/company/"]');
    let name = (el?.textContent || '').split('\n')[0].replace(/\s+/g, ' ').trim();
    // Reject obvious non-names (section headings, buttons, follower counts)
    if (/about the job|about us|apply|jobs|follow|save|^$/i.test(name) || name.split(' ').length > 6) name = '';
    return name;
  }

  function findButtonByText(root, regex) {
    return [...root.querySelectorAll('button, a[role="button"], [type="submit"]')]
      .find((b) => visible(b) && regex.test(b.textContent.trim()));
  }

  async function waitFor(fn, timeoutMs = 8000, pollMs = 300) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const res = fn();
      if (res) return res;
      await sleep(pollMs);
    }
    return null;
  }

  async function answerQuestion(questionText) {
    for (const [pattern, answer] of QA_BANK) {
      if (pattern.test(questionText)) return answer;
    }
    if (CONFIG.geminiKey) {
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${CONFIG.geminiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text:
                `You are answering a job application question on my behalf. Answer in first person, 2-4 sentences, professional, no markdown.\n\nMy CV:\n${JSON.stringify(CV)}\n\nQuestion: ${questionText}` }] }],
            }),
          }
        );
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (text) return text;
      } catch (e) {
        log('Gemini call failed, using generic answer:', e.message);
      }
    }
    return GENERIC_ANSWER;
  }

  // ======================= SELECTORS (edit here if Wellfound changes) =======================
  const SELECTORS = {
    // job cards in the search results list — Wellfound uses div[data-test] attrs on job listings
    jobCards: '[data-test="StartupResult"] a[href*="/jobs/"], a[href^="/jobs/"][class]',
    modal: '[role="dialog"], [class*="modal" i]',
    applyButtonText: /^apply$|apply now/i,
    // 2026 UI: the submit button in the "Apply to <Company>" panel is labeled "Apply"
    sendButtonText: /^apply$|^send$|submit|send application/i,
    alreadyApplied: /applied/i,
  };

  // Search-filter UI labels — never treat these as application answers.
  const FILTER_UI_RE = /^(no remote jobs|include remote jobs|only remote jobs|worldwide|distributed teams|show remote jobs|only show companies)/i;

  function closeJobUi(scope) {
    findButtonByText(scope || document, /close|cancel|×/i)?.click();
    (scope || document).querySelector?.('[aria-label="Close"]')?.click();
    document.querySelector('button[aria-label="Close" i]')?.click();
  }

  // ======================= APPLY TO ONE JOB (inside opened modal/pane) =======================
  async function fillAndSubmit(company, title) {
    // Abort immediately if Wellfound is rate-limiting / restricting the account
    const pageBite = (document.body?.innerText || '').slice(0, 4000);
    if (/access is temporarily restricted|account (has been )?restricted|temporarily restricted|too many applications|application limit|you've reached|rate limit|blocked from applying|slow down|unusual activity/i.test(pageBite)) {
      log('  🛑 account/application restriction detected — stopping');
      throw new Error('WELLFOUND_RESTRICTED');
    }

    // several overlays match the modal selector — pick the one that IS the apply
    // panel ("Apply to <Company>" + cover-letter textarea), not the page shell / filters
    const modal = await waitFor(() => {
      const dialogs = [...document.querySelectorAll(SELECTORS.modal)];
      const scored = dialogs
        .filter((d) => visible(d) && /apply to /i.test(d.textContent || ''))
        .map((d) => {
          const t = d.textContent || '';
          let score = 0;
          if (/apply to /i.test(t)) score += 5;
          if (d.querySelector('textarea')) score += 5;
          if (/what interests you/i.test(t)) score += 3;
          // Penalize the jobs-feed filter chrome that also lives in dialogs
          if (FILTER_UI_RE.test(t) || /include remote jobs|no remote jobs/i.test(t)) score -= 20;
          return { d, score };
        })
        .sort((a, b) => b.score - a.score);
      return scored.find((x) => x.score >= 5)?.d || null;
    });
    // No apply modal → we're on a bare job page (full navigation, e.g. from a
    // non-SPA search page). The page-level "Apply" button only OPENS the panel;
    // clicking it and counting a "send" was creating phantom applications. Bail.
    if (!modal) {
      log('  ⚠ no apply modal found — skipping (not counting as sent)');
      return false;
    }
    const scope = modal;

    // Location-gated job ("X is not accepting applications from your current location…")
    // → Send is disabled, nothing we fill changes that. Skip immediately.
    if (/not accepting applications from your (current )?location/i.test(scope.textContent)) {
      log('  🚫 location-blocked by company — skipping');
      closeJobUi(scope);
      return false;
    }

    // 1. Cover letter: tailored to company + role + job description, with contact footer
    const jd = scrapeJobDescription(scope);

    // External ATS — Wellfound "Apply" won't land on /jobs/applications
    if (/please apply (here|at)|apply (via|on|at) https?:\/\/|dover\.com|greenhouse\.io|lever\.co|ashbyhq\.com|workable\.com/i.test(jd + ' ' + (scope.textContent || ''))) {
      log('  🚫 external ATS apply link — skipping (not a Wellfound submit)');
      closeJobUi(scope);
      return false;
    }

    // REMOTE_ONLY: skip clear onsite-only. With APPLY_ALL_REMOTE, don't require a
    // "Remote" chip in the panel (many listings only show it on the card).
    if (CONFIG.REMOTE_ONLY) {
      const panelText = `${scope.textContent || ''} ${jd || ''}`;
      if (isClearlyOnsite(panelText)) {
        log('  🚫 onsite-only job — skipping');
        closeJobUi(scope);
        return false;
      }
      if (!CONFIG.APPLY_ALL_REMOTE && !isRemoteText(panelText)) {
        log('  🚫 not a remote job — skipping');
        closeJobUi(scope);
        return false;
      }
    }

    // Prefer the "What interests you…" box; never leave the real cover-letter blank
    const textareas = [...scope.querySelectorAll('textarea')].filter(visible);
    const coverBox =
      textareas.find((el) => /interest|cover|why|about working/i.test(labelTextOf(el))) ||
      textareas[0];
    if (coverBox) {
      const letter = await coverLetterAsync(company, title, jd);
      setValue(coverBox, letter);
      // Playwright bridge re-types this so React state is committed before Apply
      window.__aaCoverLetter = letter;
      log(`  ✍ cover letter filled (${letter.length} chars, jd=${jd ? 'yes' : 'no'})`);
    } else {
      log('  ⚠ no cover-letter textarea in apply panel — skipping');
      closeJobUi(scope);
      return false;
    }

    // 2. Any extra question textareas/inputs — find their label text and answer from CV
    const extraFields = [
      ...textareas.filter((el) => el !== coverBox),
      ...[...scope.querySelectorAll('input[type="text"]:not([value])')].filter(visible),
    ];
    for (const field of extraFields) {
      const label = labelTextOf(field);
      if (/search/i.test(label) || FILTER_UI_RE.test(label)) continue;
      if (/interest|cover|why|about working/i.test(label)) continue; // already filled as cover letter
      const answer = await answerQuestion(label);
      // unknown question + optional field → leave blank rather than paste a generic paragraph
      const required = field.required || field.getAttribute('aria-required') === 'true' || /\*/.test(label);
      if (answer === GENERIC_ANSWER && !required) { log(`  ⏭ optional unknown question skipped: "${label.slice(0, 50)}"`); continue; }
      setValue(field, answer);
      log(`  ✍ answered: "${label.slice(0, 60)}..."`);
    }

    // 3a. Wellfound location-mismatch prompt:
    // "This job does not support the locations on your profile. … I am currently in… / I can relocate to…"
    // → pick "I can relocate to…", open its dropdown, choose the offered location.
    if (/does not support the locations|update your location preferences/i.test(scope.textContent)) {
      const relocateChoice = [...scope.querySelectorAll('label, [role="radio"], button, div')]
        .filter(visible)
        .find((el) => /i can relocate/i.test(el.textContent) && el.textContent.length < 80);
      if (relocateChoice) {
        relocateChoice.click();
        log('  📍 chose "I can relocate to…"');
        await sleep(800);

        // The location picker next to it: native <select> or custom combobox
        const nativeSel = [...scope.querySelectorAll('select')].filter(visible).pop();
        const combo = [...scope.querySelectorAll('[role="combobox"], input[id*="react-select" i], [class*="select" i] input')]
          .filter(visible).pop();

        if (nativeSel) {
          const opts = [...nativeSel.options].filter((o) => o.value && !/select|choose/i.test(o.text));
          if (opts.length) { setValue(nativeSel, opts[0].value); log(`  📍 location: ${opts[0].text.trim()}`); }
        } else if (combo) {
          combo.focus();
          combo.click();
          await sleep(600);
          // options render in a portal, so search the whole document
          const opt = await waitFor(
            () => [...document.querySelectorAll('[role="option"], [id*="option" i], [class*="option" i]')].find(visible),
            3000
          );
          if (opt) { opt.click(); log(`  📍 location: ${opt.textContent.trim().slice(0, 40)}`); }
          else {
            // fallback: keyboard-select the first suggestion
            for (const key of ['ArrowDown', 'Enter']) {
              combo.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
              await sleep(300);
            }
            log('  📍 location picked via keyboard fallback');
          }
        } else {
          log('  ⚠ relocate chosen but no location dropdown found');
        }
        await sleep(500);
      }
    }

    // 3b. Dropdowns / radios / checkboxes — relocation, work-auth, location pickers etc.
    // Do NOT match bare "remote" — that was clicking Wellfound search-filter radios.
    const YES = /\byes\b|willing|open to|agree|relocat|immediat|i am able|i can/i;
    const NO_PLACEHOLDER = /^select|^choose|^--|^pick/i;

    for (const sel of [...scope.querySelectorAll('select')].filter(visible)) {
      const opts = [...sel.options].filter((o) => o.value && !NO_PLACEHOLDER.test(o.text.trim()));
      if (!opts.length) continue;
      const pick =
        opts.find((o) => YES.test(o.text)) ||
        opts.find((o) => CV.location && o.text.toLowerCase().includes(CV.location.split(',')[0].trim().toLowerCase())) ||
        opts[0];
      setValue(sel, pick.value);
      log(`  ☑ selected "${pick.text.trim()}" for "${labelTextOf(sel).slice(0, 50)}"`);
    }

    const radioGroups = {};
    for (const r of [...scope.querySelectorAll('input[type="radio"]')].filter(visible)) {
      const lab = labelTextOf(r);
      if (FILTER_UI_RE.test(lab)) continue; // jobs-feed remote preference radios
      (radioGroups[r.name || lab] ||= []).push(r);
    }
    for (const group of Object.values(radioGroups)) {
      const groupCtx = (group[0].closest('fieldset')?.textContent || group.map((r) => labelTextOf(r)).join(' ')).slice(0, 200);
      if (FILTER_UI_RE.test(groupCtx) || /include remote jobs|no remote jobs|only remote jobs/i.test(groupCtx)) continue;
      let pick = null;
      if (/gender|^sex\b/i.test(groupCtx)) {
        pick = group.find((r) => { const l = labelTextOf(r); return /male/i.test(l) && !/female/i.test(l); });
      } else if (/disability|disabled/i.test(groupCtx)) {
        pick = group.find((r) => /no disability|not disabled|^no\b|none/i.test(labelTextOf(r)));
      }
      pick = pick || group.find((r) => YES.test(labelTextOf(r))) || group[0];
      if (!pick.checked) pick.click();
      log(`  ☑ radio "${labelTextOf(pick).slice(0, 50)}"`);
    }

    for (const cb of [...scope.querySelectorAll('input[type="checkbox"]')].filter(visible)) {
      const own = labelTextOf(cb);
      if (FILTER_UI_RE.test(own)) continue;
      const groupText = (cb.closest('fieldset')?.querySelector('legend')?.textContent ||
                         cb.closest('fieldset, [role="group"]')?.textContent || '').trim();
      if (FILTER_UI_RE.test(groupText) || /include remote jobs|distributed teams/i.test(groupText)) continue;
      const isLocationQuestion = /relocat|locat|city|office|work from|based in|move to/i.test(groupText);
      if (!cb.checked &&
          (isLocationQuestion || /relocat|agree|confirm|authoriz|terms|acknowledge/i.test(own))) {
        cb.click();
        log(`  ☑ checked "${own.slice(0, 50)}"`);
      }
    }

    // 4. Send — Apply button INSIDE the apply panel (not feed filters)
    await sleep(800); // let React finish validating after setValue
    const findSend = () => {
      const btns = [...scope.querySelectorAll('button, a[role="button"], [type="submit"]')]
        .filter((b) => visible(b) && !b.disabled && SELECTORS.sendButtonText.test(b.textContent.trim()));
      return btns.find((b) => /^apply$/i.test(b.textContent.trim())) ||
             btns.find((b) => /^(send|submit|send application)$/i.test(b.textContent.trim())) ||
             null;
    };
    let sendBtn = await waitFor(findSend, 12000);
    if (!sendBtn) {
      const disabledBtn = [...scope.querySelectorAll('button, [type="submit"]')]
        .find((b) => SELECTORS.sendButtonText.test(b.textContent.trim()) && b.disabled);
      log(disabledBtn
        ? '  🚫 Send button is disabled (application blocked) — skipping'
        : '  ⚠ no Send button found after waiting — skipping');
      closeJobUi(scope);
      return false;
    }
    if (CONFIG.DRY_RUN) {
      log('  🔍 DRY_RUN — would click:', sendBtn.textContent.trim());
      closeJobUi(scope);
      return true;
    }

    // LIVE submit must go through Playwright (real trusted click + GraphQL CreateJobApplication).
    // In-page el.click() was logging false "panel-applied" successes that never hit /jobs/applications.
    sendBtn.setAttribute('data-aa-submit', '1');
    if (typeof window.__aaPwSubmitApply === 'function') {
      log('  🖱 Playwright submitting Apply (waiting for CreateJobApplication)…');
      let result = null;
      try {
        result = await window.__aaPwSubmitApply();
      } catch (e) {
        log('  ⚠ Playwright submit error: ' + (e && e.message ? e.message : e));
      }
      if (result && result.ok) {
        log(`  ✅ application confirmed (graphql) op=CreateJobApplication status=${result.status || 200}`);
        return true;
      }
      const ops = result && result.seenOps && result.seenOps.length
        ? ` seenOps=[${result.seenOps.join(',')}]`
        : '';
      const btns = result && result.buttons && result.buttons.length
        ? ` buttons=[${result.buttons.join(' | ')}]`
        : '';
      const detail = result && result.body ? ` body=${String(result.body).slice(0, 120)}` : '';
      log(`  ⚠ Playwright submit failed (${(result && result.reason) || 'unknown'})${ops}${btns}${detail} — not counting`);
      closeJobUi(scope);
      return false;
    }

    // Fallback when not running under the Playwright runner (manual DevTools paste)
    log('  🖱 fallback in-page click (no Playwright bridge)');
    clickLikeHuman(sendBtn);
    const beforeSnack = (document.body?.innerText || '').slice(0, 4000);
    const ok = await waitFor(() => {
      const bite = (document.body?.innerText || '').slice(0, 6000);
      if (!/application sent/i.test(beforeSnack) && /application sent/i.test(bite)) return 'toast-sent';
      return null;
    }, 10000);
    if (ok) {
      log(`  ✅ application confirmed (${ok})`);
      return true;
    }
    log('  ⚠ Apply clicked but no confirmation — not counting as sent');
    closeJobUi(scope);
    return false;
  }

  // ======================= MAIN LOOP =======================
  const titleOk = (t) => {
    if (CONFIG.APPLY_ALL_REMOTE && CONFIG.REMOTE_ONLY) return true;
    const lower = t.toLowerCase();
    return CONFIG.TITLE_KEYWORDS.some((k) => lower.includes(k)) &&
           !CONFIG.TITLE_BLOCKLIST.some((k) => lower.includes(k));
  };

  // Positive remote signal (panel/JD). Card text is often incomplete, so listing is looser.
  function isRemoteText(text) {
    const hay = (text || '').toLowerCase();
    if (!hay) return false;
    if (/\b(on-?site only|in-?office only|office only)\b/.test(hay) && !/\bremote\b/.test(hay)) return false;
    if (/\bhybrid only\b/.test(hay) && !/\bremote\b/.test(hay)) return false;
    return /\b(remote only|fully remote|100%\s*remote|remote\b|work from (home|anywhere)|wfh|distributed team)\b/.test(hay);
  }

  function isClearlyOnsite(text) {
    const hay = (text || '').toLowerCase();
    return /\b(on-?site only|in-?office only|office only)\b/.test(hay) && !/\bremote\b/.test(hay);
  }

  function jobIsRemote(job, jd = '') {
    if (!CONFIG.REMOTE_ONLY) return true;
    // When applying to all remotes: don't drop cards for missing "Remote" chip —
    // the open-panel check still enforces remote before submit.
    if (CONFIG.APPLY_ALL_REMOTE) {
      return !isClearlyOnsite(`${job.cardText || ''} ${job.title || ''} ${jd || ''}`);
    }
    return isRemoteText(`${job.cardText || ''} ${job.title || ''} ${jd || ''}`);
  }

  // Age in days (fractional for hours/minutes). Lower = newer. Missing stamp → mid priority.
  function postedAgeDays(text) {
    const hay = text || '';
    if (/just now|moments? ago|today\b/i.test(hay)) return 0;
    const m = hay.match(/(?:posted\s+)?(?:about\s+)?(\d+)\+?\s*(minute|hour|day|week|month)s?\s+ago/i);
    if (!m) return 3; // unknown — after very fresh, before week-old
    const n = +m[1];
    const u = m[2].toLowerCase();
    if (u.startsWith('minute')) return n / (60 * 24);
    if (u.startsWith('hour')) return n / 24;
    if (u.startsWith('day')) return n;
    if (u.startsWith('week')) return n * 7;
    return n * 30;
  }

  // Set Wellfound location preference to "Only remote jobs" so the feed itself is remote-first.
  async function ensureRemoteFilter() {
    if (!CONFIG.REMOTE_ONLY) return;
    const already = [...document.querySelectorAll('button, [role="button"], label, span')]
      .some((el) => visible(el) && /only remote jobs/i.test(el.textContent.trim()) &&
        (el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-pressed') === 'true' ||
         el.matches?.('input:checked') || /✓|✔/.test(el.textContent)));
    // Also: a visible selected chip saying Only remote
    const chip = [...document.querySelectorAll('button, [role="button"]')]
      .find((el) => visible(el) && /^only remote( jobs)?$/i.test(el.textContent.trim()) && el.textContent.trim().length < 24);
    if (chip) { log('📍 remote filter already active (Only remote)'); return; }

    // Click a radio/label "Only remote jobs" if already in the DOM (filter panel open)
    const direct = [...document.querySelectorAll('label, button, [role="radio"], [role="option"], span')]
      .filter(visible)
      .find((el) => /^only remote jobs$/i.test(el.textContent.trim()));
    if (direct) {
      direct.click();
      log('📍 set filter: Only remote jobs');
      await sleep(2500);
      return;
    }

    // Location oval defaults to "Worldwide" / "Remote" — open it
    const locBtn = [...document.querySelectorAll('button, [role="button"], [role="combobox"]')]
      .filter(visible)
      .find((el) => {
        const t = el.textContent.trim();
        return t.length < 48 && /^(worldwide|remote|only remote|location|india|united)/i.test(t);
      });
    if (!locBtn) { log('⚠ could not find location/remote filter control — relying on per-job checks'); return; }
    locBtn.click();
    await sleep(800);

    const onlyRemote = await waitFor(
      () => [...document.querySelectorAll('button, [role="option"], [role="menuitem"], [role="radio"], label, li, div, span')]
        .filter(visible)
        .find((el) => /^only remote( jobs)?$/i.test(el.textContent.trim())),
      4000
    );
    if (onlyRemote) {
      onlyRemote.click();
      log('📍 set filter: Only remote jobs');
      await sleep(2500);
    } else {
      log('⚠ "Only remote" option not found — relying on per-job remote checks');
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    }
  }

  // Prefer "Most recent" / newest sort on the jobs feed when available.
  async function ensureNewestSort() {
    const sortBtn = [...document.querySelectorAll('button, [role="button"], [role="combobox"]')]
      .filter(visible)
      .find((el) => {
        const t = el.textContent.trim();
        return t.length < 40 && /sort|most recent|newest|recommended|best match/i.test(t);
      });
    if (!sortBtn) return;
    if (/most recent|newest|date/i.test(sortBtn.textContent)) {
      log('📅 sort already: ' + sortBtn.textContent.trim().slice(0, 30));
      return;
    }
    sortBtn.click();
    await sleep(600);
    const opt = await waitFor(
      () => [...document.querySelectorAll('button, [role="option"], [role="menuitem"], li, div, span')]
        .filter(visible)
        .find((el) => /^(most recent|newest|date posted|recently posted)$/i.test(el.textContent.trim())),
      3000
    );
    if (opt) {
      opt.click();
      log('📅 set sort: ' + opt.textContent.trim());
      await sleep(2000);
    } else {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    }
  }

  // 2026 UI: job cards no longer carry an Apply button. Clicking the job link opens
  // an SPA overlay (URL gains ?job_listing_slug=…) with the "Apply to <Company>"
  // panel — a client-side route change, so this pasted script keeps running.
  function findJobRows() {
    const rows = [];
    const seenHref = new Set();
    for (const a of document.querySelectorAll('a[href*="/jobs/"]')) {
      // real job links look like /jobs/4491644-some-slug (nav "Jobs" link has no id)
      if (!/\/jobs\/\d/.test(a.getAttribute('href') || '')) continue;
      if (!visible(a) || a.textContent.trim().length < 4) continue;
      const href = a.href.split('?')[0];
      if (seenHref.has(href)) continue;
      seenHref.add(href);
      let row = a.closest('div');
      for (let i = 0; i < 5 && row && row.textContent.trim().length < 60; i++) row = row.parentElement;
      row = row || a.parentElement;
      // already applied? the card shows an "Applied" stamp
      if (SELECTORS.alreadyApplied.test([...row.querySelectorAll('button, span')].map((e) => e.textContent.trim()).find((t) => /^applied$/i.test(t)) || '')) continue;
      const cardText = (row.textContent || '').replace(/\s+/g, ' ').trim();
      const ageDays = postedAgeDays(cardText);
      // only fresh jobs: skip anything posted more than 14 days ago
      if (ageDays > 14) continue;
      // REMOTE_ONLY listing: drop clear onsite-only cards; panel re-checks before submit
      if (CONFIG.REMOTE_ONLY) {
        if (isClearlyOnsite(cardText)) continue;
        if (!CONFIG.APPLY_ALL_REMOTE && !isRemoteText(cardText)) continue;
      }
      const company = (row.querySelector('img[alt*="logo" i]')?.alt || '')
        .replace(/company logo/i, '').trim();
      const salary = (row.textContent.match(/(?:₹|\$|€)\s?[\d.,k]+\s?(?:[–-]\s?(?:₹|\$|€)?\s?[\d.,k]+)?k?/i) || [''])[0].trim();
      rows.push({ href, title: cleanTitle(a.textContent), company, salary, linkEl: a, cardText, ageDays });
    }
    // Newest posted first (hours/minutes beat days)
    rows.sort((a, b) => a.ageDays - b.ageDays || a.title.localeCompare(b.title));
    return rows;
  }

  // When the current page runs out of matching jobs, hop to these Wellfound
  // search pages (remote + all-location role pages). Navigation uses Wellfound's
  // own Next.js router (window.next.router) — a client-side route change, so
  // this pasted script KEEPS RUNNING across pages. A bad/404 slug just yields
  // zero jobs and we move on to the next one.
  // /role/* pages render empty for logged-in sessions (verified Jul 2026) — the
  // /jobs feed with infinite scroll is the real inventory. /location/india as backup.
  // '/location/india' removed: job clicks there are FULL navigations (no SPA
  // overlay) — the script dies, gets re-injected each page, and phantom-applied
  // to the same jobs in a loop (2026-08-06). /jobs infinite scroll only.
  const SEARCH_PAGES = ['/jobs'];
  // after a full page load onto one of the search pages, resume from the NEXT one —
  // restarting at 0 would reload the same page forever
  let searchIdx = SEARCH_PAGES.indexOf(location.pathname) + 1;

  async function goToNextSearchPage() {
    if (searchIdx >= SEARCH_PAGES.length) return false;
    const url = SEARCH_PAGES[searchIdx++];
    log(`🌐 Moving to next search page: ${url}`);
    if (window.next?.router?.push) {
      window.next.router.push(url);
    } else {
      log('⚠ SPA router not found — doing a full page load. PASTE THE SCRIPT AGAIN after the page loads to continue.');
      location.href = url;
      return false; // script dies on full reload; user re-pastes
    }
    await sleep(6000); // let the new results render
    window.scrollTo(0, 400);
    return true;
  }

  let applied = 0;
  const seen = new Set();

  log(`Starting. DRY_RUN=${CONFIG.DRY_RUN}, max=${CONFIG.MAX_APPLICATIONS}, REMOTE_ONLY=${CONFIG.REMOTE_ONLY}, APPLY_ALL_REMOTE=${CONFIG.APPLY_ALL_REMOTE}`);
  log('Tip: keep this tab focused and do not navigate away. Applying newest remote jobs first.');
  await sleep(5000); // job cards render after load — don't declare the page empty too early
  await ensureRemoteFilter();
  await ensureNewestSort();

  while (applied < CONFIG.MAX_APPLICATIONS) {
    const allRows = findJobRows(); // already sorted newest-first
    const jobs = allRows.filter((j) => !seen.has(j.href) && titleOk(j.title) && jobIsRemote(j));

    if (!jobs.length) {
      // Diagnostics so failures are debuggable from the console output
      log(`(this page: ${allRows.length} remote job cards found, 0 still to try` +
          (allRows.length ? ` — newest samples: ${allRows.slice(0, 3).map((j) => `"${j.title}" (~${j.ageDays.toFixed(1)}d)`).join(', ')}` : '') + ')');

      // Try to load more results on this page first
      const more = findButtonByText(document, /load more|show more/i); // "next" is too generic — could hit a form's Next button
      if (more) { more.click(); await sleep(3000); continue; }
      // infinite-scroll feed: keep scrolling — new cards load in batches
      let grew = false;
      for (let s = 0; s < 6 && !grew; s++) {
        window.scrollTo(0, document.body.scrollHeight);
        await sleep(3000);
        grew = findJobRows().some((j) => !seen.has(j.href) && titleOk(j.title) && jobIsRemote(j));
      }
      if (grew) continue;

      // Page exhausted → search globally across role pages
      if (await goToNextSearchPage()) {
        await ensureRemoteFilter();
        await ensureNewestSort();
        continue;
      }
      log('All search pages exhausted. Done.');
      break;
    }

    const job = jobs[0];
    seen.add(job.href);
    log(`▶ Applying: ${job.title} @ ${job.company || '?'} | ${job.href} | ${job.salary || ''} | ~${job.ageDays.toFixed(1)}d ago`);
    job.linkEl.scrollIntoView({ block: 'center' });
    await sleep(500);
    // Stay in ONE tab — target=_blank opens extras and each tab re-injects the script.
    try {
      job.linkEl.removeAttribute('target');
      const u = new URL(job.href, location.origin);
      if (window.next?.router?.push) {
        await window.next.router.push(u.pathname + u.search + u.hash);
      } else {
        job.linkEl.click();
      }
    } catch (e) {
      job.linkEl.removeAttribute('target');
      job.linkEl.click();
    }
    await sleep(3000);

    let ok = false;
    try {
      ok = await fillAndSubmit(job.company || getCompany(), job.title);
    } catch (e) {
      if (/WELLFOUND_RESTRICTED/i.test(String(e && e.message || e))) {
        log('🛑 Stopping run — Wellfound restricted this account. Wait before applying again.');
        break;
      }
      throw e;
    }
    if (ok) {
      applied++;
      log(`  progress: ${applied}/${CONFIG.MAX_APPLICATIONS}`);
    }
    // close the job overlay (top-right ✕) so the next card is clickable
    await sleep(1000);
    closeJobUi();
    await sleep(1000);
    await humanDelay();
  }

  log(`Finished. ${CONFIG.DRY_RUN ? 'DRY RUN — nothing was actually sent. Set CONFIG.DRY_RUN = false and re-run to apply for real.' : `Applied to ${applied} jobs.`}`);
})();
