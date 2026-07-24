const MODULE_NAME = 'sillytavern_rp_to_novel';

const DEFAULT_SETTINGS = {
    start: 1,
    end: 0,
    pointOfView: '第三人称',
    style: '细腻自然，重视人物情绪、动作和环境氛围',
    dialogue: '尽量保留关键台词，允许为行文自然适度润色',
    customInstruction: '',
    chunkChars: 12000,
    responseLength: 3000,
    includeSystem: false,
};

let settings;
let generatedNovel = '';
let isGenerating = false;
let stopRequested = false;

function context() {
    if (!globalThis.SillyTavern?.getContext) {
        throw new Error('未检测到 SillyTavern 扩展 API');
    }
    return globalThis.SillyTavern.getContext();
}

function notify(type, message) {
    if (globalThis.toastr?.[type]) {
        globalThis.toastr[type](message, 'RP 聊天转小说');
    } else {
        console[type === 'error' ? 'error' : 'log'](`[${MODULE_NAME}] ${message}`);
    }
}

function plainText(value) {
    const documentNode = new DOMParser().parseFromString(String(value ?? ''), 'text/html');
    return (documentNode.body.textContent || '')
        .replace(/\r\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function loadSettings() {
    const ctx = context();
    ctx.extensionSettings[MODULE_NAME] ||= {};
    settings = Object.assign({}, DEFAULT_SETTINGS, ctx.extensionSettings[MODULE_NAME]);
    ctx.extensionSettings[MODULE_NAME] = settings;
}

function saveSettings() {
    context().saveSettingsDebounced();
}

function currentMessages() {
    const chat = context().chat;
    return Array.isArray(chat) ? chat : [];
}

function normalizeRange() {
    const total = currentMessages().length;
    const start = Math.min(Math.max(Number(settings.start) || 1, 1), Math.max(total, 1));
    const requestedEnd = Number(settings.end) || total;
    const end = Math.min(Math.max(requestedEnd, start), total);
    return { start, end, total };
}

function messageSpeaker(message) {
    if (message.name) return message.name;
    if (message.is_user) return context().name1 || '用户';
    return context().name2 || '角色';
}

function selectedTranscript() {
    const { start, end, total } = normalizeRange();
    if (!total) throw new Error('当前聊天没有可转换的消息');

    const selected = currentMessages().slice(start - 1, end);
    const lines = selected
        .map((message, offset) => ({ message, number: start + offset }))
        .filter(({ message }) => settings.includeSystem || !message.is_system)
        .map(({ message, number }) => {
            const text = plainText(message.mes);
            if (!text) return '';
            return `[消息 ${number}｜${messageSpeaker(message)}]\n${text}`;
        })
        .filter(Boolean);

    if (!lines.length) throw new Error('选择范围内没有可转换的 RP 内容');
    return lines;
}

function splitTranscript(entries, maxChars) {
    const chunks = [];
    let current = [];
    let currentLength = 0;

    for (const entry of entries) {
        if (current.length && currentLength + entry.length + 2 > maxChars) {
            chunks.push(current.join('\n\n'));
            current = [];
            currentLength = 0;
        }
        current.push(entry);
        currentLength += entry.length + 2;
    }
    if (current.length) chunks.push(current.join('\n\n'));
    return chunks;
}

function buildPrompt(chunk, index, total, previousTail) {
    const continuity = previousTail
        ? `\n【上一部分小说结尾，仅用于衔接，禁止重复】\n${previousTail}\n`
        : '';
    const custom = settings.customInstruction.trim()
        ? `\n【用户补充要求】\n${settings.customInstruction.trim()}\n`
        : '';

    return `你是一名中文小说编辑。请把下面的 RP 聊天记录改写成可直接阅读的小说正文。

【硬性要求】
1. 忠实保留原记录中的人物关系、事实、事件顺序、情绪变化和重要台词，不擅自增加会改变剧情的新事件。
2. 删除聊天界面痕迹、消息编号、指令感、重复刷句和不属于故事的交流。
3. 用${settings.pointOfView}叙述。
4. 文风：${settings.style}。
5. 台词处理：${settings.dialogue}。
6. 用动作、神态、环境和心理活动连接原本零散的对话，避免流水账与总结腔。
7. 只输出小说正文，不要解释过程，不要写“以下是改写结果”。
8. 这是第 ${index + 1}/${total} 部分。${index > 0 ? '自然承接上一部分，不重复开场。' : '从适合小说的场景切入。'}
${continuity}${custom}
【本部分 RP 记录】
${chunk}`;
}

function setProgress(text, value = null) {
    const label = document.querySelector('#rpn-progress-text');
    const bar = document.querySelector('#rpn-progress-bar');
    if (label) label.textContent = text;
    if (bar && value !== null) bar.style.width = `${Math.max(0, Math.min(100, value))}%`;
}

function updateOutput(text) {
    generatedNovel = text;
    const output = document.querySelector('#rpn-output');
    if (output) output.value = text;
}

function setGenerating(active) {
    isGenerating = active;
    document.querySelectorAll('#rpn-modal input, #rpn-modal select, #rpn-modal textarea')
        .forEach(element => {
            if (element.id !== 'rpn-output') element.disabled = active;
        });
    const generate = document.querySelector('#rpn-generate');
    const stop = document.querySelector('#rpn-stop');
    if (generate) generate.hidden = active;
    if (stop) stop.hidden = !active;
}

async function generateNovel() {
    if (isGenerating) return;

    try {
        readForm();
        const transcript = selectedTranscript();
        const chunks = splitTranscript(transcript, Math.max(3000, Number(settings.chunkChars) || 12000));
        stopRequested = false;
        setGenerating(true);
        updateOutput('');

        const results = [];
        for (let index = 0; index < chunks.length; index++) {
            if (stopRequested) break;
            setProgress(`正在生成第 ${index + 1}/${chunks.length} 部分…`, (index / chunks.length) * 100);
            const previousTail = results.at(-1)?.slice(-1800) || '';
            const prompt = buildPrompt(chunks[index], index, chunks.length, previousTail);
            const result = await context().generateRaw({
                prompt,
                responseLength: Math.max(300, Number(settings.responseLength) || 3000),
                trimNames: false,
            });
            if (!String(result || '').trim()) {
                throw new Error(`第 ${index + 1} 部分没有生成内容`);
            }
            results.push(String(result).trim());
            updateOutput(results.join('\n\n'));
            setProgress(`已完成 ${index + 1}/${chunks.length} 部分`, ((index + 1) / chunks.length) * 100);
        }

        if (stopRequested) {
            setProgress(`已停止，保留前 ${results.length} 部分`, null);
            notify('warning', '生成已停止，已完成的正文仍可复制或导出');
        } else {
            setProgress(`转换完成，共 ${chunks.length} 部分`, 100);
            notify('success', '小说转换完成');
        }
    } catch (error) {
        console.error(`[${MODULE_NAME}]`, error);
        setProgress('生成失败', null);
        notify('error', error.message || String(error));
    } finally {
        setGenerating(false);
    }
}

function readForm() {
    const fields = {
        start: '#rpn-start',
        end: '#rpn-end',
        pointOfView: '#rpn-pov',
        style: '#rpn-style',
        dialogue: '#rpn-dialogue',
        customInstruction: '#rpn-custom',
        chunkChars: '#rpn-chunk',
        responseLength: '#rpn-length',
        includeSystem: '#rpn-system',
    };

    for (const [key, selector] of Object.entries(fields)) {
        const element = document.querySelector(selector);
        if (!element) continue;
        settings[key] = element.type === 'checkbox' ? element.checked : element.value;
    }
    saveSettings();
}

function syncForm() {
    const total = currentMessages().length;
    document.querySelector('#rpn-start').value = settings.start || 1;
    document.querySelector('#rpn-end').value = settings.end || total;
    document.querySelector('#rpn-start').max = total || 1;
    document.querySelector('#rpn-end').max = total || 1;
    document.querySelector('#rpn-pov').value = settings.pointOfView;
    document.querySelector('#rpn-style').value = settings.style;
    document.querySelector('#rpn-dialogue').value = settings.dialogue;
    document.querySelector('#rpn-custom').value = settings.customInstruction;
    document.querySelector('#rpn-chunk').value = settings.chunkChars;
    document.querySelector('#rpn-length').value = settings.responseLength;
    document.querySelector('#rpn-system').checked = settings.includeSystem;
    document.querySelector('#rpn-count').textContent = `当前聊天共 ${total} 条消息`;
    updateOutput(generatedNovel);
}

async function copyNovel() {
    if (!generatedNovel.trim()) return notify('warning', '还没有可复制的小说');
    await navigator.clipboard.writeText(generatedNovel);
    notify('success', '已复制到剪贴板');
}

function downloadNovel() {
    if (!generatedNovel.trim()) return notify('warning', '还没有可导出的小说');
    const title = context().name2 ? `${context().name2}-RP小说` : 'RP小说';
    const blob = new Blob([`# ${title}\n\n${generatedNovel}\n`], { type: 'text/markdown;charset=utf-8' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `${title}-${new Date().toISOString().slice(0, 10)}.md`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function openModal() {
    syncForm();
    document.querySelector('#rpn-modal').classList.add('rpn-open');
}

function closeModal() {
    if (isGenerating) {
        notify('warning', '请先停止生成再关闭窗口');
        return;
    }
    readForm();
    document.querySelector('#rpn-modal').classList.remove('rpn-open');
}

function modalMarkup() {
    return `
        <div id="rpn-modal" aria-hidden="true">
            <div class="rpn-backdrop"></div>
            <section class="rpn-dialog" role="dialog" aria-modal="true" aria-labelledby="rpn-title">
                <header class="rpn-header">
                    <div>
                        <h2 id="rpn-title">📖 RP 聊天转小说</h2>
                        <span id="rpn-count"></span>
                    </div>
                    <button id="rpn-close" class="menu_button rpn-icon-button" title="关闭">✕</button>
                </header>
                <div class="rpn-body">
                    <div class="rpn-settings">
                        <div class="rpn-grid">
                            <label>起始消息<input id="rpn-start" type="number" min="1"></label>
                            <label>结束消息<input id="rpn-end" type="number" min="1"></label>
                        </div>
                        <label>叙述视角
                            <select id="rpn-pov">
                                <option>第三人称</option>
                                <option>第一人称（用户角色）</option>
                                <option>第一人称（AI 角色）</option>
                            </select>
                        </label>
                        <label>小说文风<textarea id="rpn-style" rows="2"></textarea></label>
                        <label>台词处理
                            <select id="rpn-dialogue">
                                <option>尽量保留关键台词，允许为行文自然适度润色</option>
                                <option>最大限度保留原台词</option>
                                <option>大胆润色台词，但不改变原意</option>
                            </select>
                        </label>
                        <label>补充要求（可选）<textarea id="rpn-custom" rows="3" placeholder="例如：偏悬疑氛围；不要替角色增加内心独白"></textarea></label>
                        <details>
                            <summary>高级设置</summary>
                            <div class="rpn-grid">
                                <label>每批输入字符<input id="rpn-chunk" type="number" min="3000" step="1000"></label>
                                <label>每批输出长度<input id="rpn-length" type="number" min="300" step="100"></label>
                            </div>
                            <label class="rpn-check"><input id="rpn-system" type="checkbox">包含系统消息</label>
                        </details>
                    </div>
                    <div class="rpn-result">
                        <div class="rpn-progress"><div id="rpn-progress-bar"></div></div>
                        <span id="rpn-progress-text">准备就绪</span>
                        <textarea id="rpn-output" placeholder="生成的小说会出现在这里，你也可以在导出前直接修改。"></textarea>
                    </div>
                </div>
                <footer class="rpn-footer">
                    <button id="rpn-copy" class="menu_button">复制</button>
                    <button id="rpn-download" class="menu_button">导出 Markdown</button>
                    <span class="rpn-spacer"></span>
                    <button id="rpn-stop" class="menu_button rpn-danger" hidden>生成完本批后停止</button>
                    <button id="rpn-generate" class="menu_button rpn-primary">开始转换</button>
                </footer>
            </section>
        </div>`;
}

function settingsMarkup() {
    return `
        <div id="rpn-settings" class="extension_container">
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>📖 RP 聊天转小说</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <p>把当前 RP 聊天整理为连贯的小说正文，复用酒馆当前模型。</p>
                    <button id="rpn-open" class="menu_button">打开小说转换器</button>
                </div>
            </div>
        </div>`;
}

function bindEvents() {
    document.querySelector('#rpn-open').addEventListener('click', openModal);
    document.querySelector('#rpn-close').addEventListener('click', closeModal);
    document.querySelector('.rpn-backdrop').addEventListener('click', closeModal);
    document.querySelector('#rpn-generate').addEventListener('click', generateNovel);
    document.querySelector('#rpn-stop').addEventListener('click', () => {
        stopRequested = true;
        setProgress('将在当前批次生成结束后停止…', null);
    });
    document.querySelector('#rpn-copy').addEventListener('click', copyNovel);
    document.querySelector('#rpn-download').addEventListener('click', downloadNovel);
    document.querySelector('#rpn-output').addEventListener('input', event => {
        generatedNovel = event.target.value;
    });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && document.querySelector('#rpn-modal')?.classList.contains('rpn-open')) {
            closeModal();
        }
    });
}

function initialize() {
    try {
        loadSettings();
        const settingsHost = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
        if (!settingsHost) throw new Error('找不到扩展设置区域');
        settingsHost.insertAdjacentHTML('beforeend', settingsMarkup());
        document.body.insertAdjacentHTML('beforeend', modalMarkup());
        bindEvents();
        console.log(`[${MODULE_NAME}] loaded`);
    } catch (error) {
        console.error(`[${MODULE_NAME}] failed to load`, error);
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initialize, { once: true });
} else {
    initialize();
}
