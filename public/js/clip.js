/* ============================================
   TREEZ AFRICA SYSTEMS — Secure Clipboard (/clip/)
   Text is encrypted here, in the browser, with AES-256-GCM and a fresh random key. The server
   (src/clips.ts) stores only the ciphertext. The key travels in the link after the #, which
   browsers never send anywhere. Opened clips are never written into the page: the text goes
   straight from decryption to the clipboard.
   ============================================ */

document.addEventListener('DOMContentLoaded', () => {
  const api = window.TREEZ_API;
  const sealCard = document.getElementById('clipSeal');
  const openCard = document.getElementById('clipOpen');
  if (!api || !sealCard || !openCard) return;

  const MAX_CHARS = 100000;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const $ = (id) => document.getElementById(id);

  // ---- Encoding and crypto helpers ----
  function toBase64url(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function fromBase64url(value) {
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  const importKey = (raw, usage) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [usage]);
  const keyCheckOf = async (raw) => toBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)));

  function showMessage(el, kind, message) {
    el.className = `form-message ${kind}`;
    el.textContent = message;
    el.style.display = 'block';
  }

  function hideMessage(el) {
    el.className = 'form-message';
    el.textContent = '';
    el.style.display = '';
  }

  function formatExpiry(iso) {
    const date = new Date(iso);
    const ms = date - Date.now();
    const hours = Math.round(ms / 3600000);
    const relative = ms < 3600000 ? `${Math.max(Math.round(ms / 60000), 1)} min`
      : hours < 48 ? `${hours} h` : `${Math.round(ms / 86400000)} days`;
    return `in ${relative} · ${date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`;
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} byte${bytes === 1 ? '' : 's'}`;
    return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  }

  // Link format: /clip/#<12-character id>.<43-character key>
  function parseHash() {
    const match = window.location.hash.match(/^#([A-Za-z0-9]{12})\.([A-Za-z0-9_-]{43})$/);
    return match ? { id: match[1], key: match[2] } : null;
  }

  // =========================================================
  // Seal: encrypt in the browser, upload only the ciphertext
  // =========================================================
  const form = $('clipForm');
  const textarea = $('clipText');
  const count = $('clipCount');
  const revealBtn = $('clipReveal');
  const pasteBtn = $('clipPaste');
  const maskState = $('clipMaskState');
  const formMessage = $('clipFormMessage');
  const result = $('clipResult');
  const resultMessage = $('clipResultMessage');
  let spamCheck = null;
  let sealed = null; // { id, deleteToken } of the clip just made, for "Delete now"

  function updateCount() {
    count.textContent = `${textarea.value.length.toLocaleString()} / ${MAX_CHARS.toLocaleString()} characters`;
  }

  function setMasked(masked) {
    textarea.classList.toggle('is-masked', masked);
    revealBtn.setAttribute('aria-pressed', String(!masked));
    revealBtn.querySelector('span').textContent = masked ? 'Show' : 'Hide';
    maskState.textContent = masked ? 'Hidden as you type' : 'Visible on your screen';
  }

  textarea.addEventListener('input', updateCount);
  revealBtn.addEventListener('click', () => setMasked(!textarea.classList.contains('is-masked')));

  // Reading the clipboard needs permission; browsers without the API just use Ctrl/Cmd V.
  if (navigator.clipboard?.readText) {
    pasteBtn.hidden = false;
    pasteBtn.addEventListener('click', async () => {
      try {
        const pasted = await navigator.clipboard.readText();
        if (!pasted) return showMessage(formMessage, 'error', 'Your clipboard has no text in it.');
        const { selectionStart: start, selectionEnd: end, value } = textarea;
        textarea.value = value.slice(0, start) + pasted + value.slice(end);
        textarea.selectionStart = textarea.selectionEnd = start + pasted.length;
        textarea.focus();
        updateCount();
        hideMessage(formMessage);
      } catch {
        showMessage(formMessage, 'error', 'Your browser did not allow reading the clipboard. Click in the box and press Ctrl+V (Cmd+V on a Mac) instead.');
      }
    });
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    hideMessage(formMessage);
    const text = textarea.value;
    if (!text.trim()) return showMessage(formMessage, 'error', 'Paste or type some text to seal first.');
    if (text.length > MAX_CHARS) return showMessage(formMessage, 'error', `That text is too long (${MAX_CHARS.toLocaleString()} characters at most).`);

    const submitBtn = form.querySelector('button[type="submit"]');
    const original = submitBtn.innerHTML;
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span class="btn-spinner"></span> Sealing...';

    try {
      const rawKey = crypto.getRandomValues(new Uint8Array(32));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const key = await importKey(rawKey, 'encrypt');
      const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(text)));
      const burn = $('clipBurn').checked;
      const created = await api.clips.create({
        ciphertext: toBase64url(ciphertext),
        iv: toBase64url(iv),
        keyCheck: await keyCheckOf(rawKey),
        expires: $('clipExpires').value,
        burn,
        turnstileToken: await spamCheck.getToken()
      });
      spamCheck.reset();

      const link = `${window.location.origin}/clip/#${created.id}.${toBase64url(rawKey)}`;
      sealed = { id: created.id, deleteToken: created.deleteToken };
      textarea.value = '';
      updateCount();
      setMasked(true);
      $('clipLink').value = link;
      $('clipOpenLink').href = link;
      $('clipResultExpiry').textContent = formatExpiry(created.expiresAt);
      $('clipResultBurn').textContent = burn ? 'deleted after the first copy' : 'kept until it expires';
      $('clipDelete').disabled = false;
      hideMessage(resultMessage);
      form.hidden = true;
      result.hidden = false;
    } catch (error) {
      spamCheck.reset();
      showMessage(formMessage, 'error', error.message || 'The clip could not be sealed. Please try again.');
    } finally {
      submitBtn.disabled = false;
      submitBtn.innerHTML = original;
    }
  });

  $('clipCopyLink').addEventListener('click', async () => {
    const label = $('clipCopyLink').querySelector('span');
    try {
      await navigator.clipboard.writeText($('clipLink').value);
      label.textContent = 'Copied';
    } catch {
      $('clipLink').select();
      label.textContent = 'Press Ctrl+C';
    }
    setTimeout(() => { label.textContent = 'Copy link'; }, 2000);
  });

  $('clipDelete').addEventListener('click', async () => {
    if (!sealed) return;
    const deleteBtn = $('clipDelete');
    deleteBtn.disabled = true;
    try {
      await api.clips.remove(sealed.id, sealed.deleteToken);
      sealed = null;
      $('clipLink').value = '';
      $('clipOpenLink').removeAttribute('href');
      showMessage(resultMessage, 'success', 'Deleted. The link no longer works.');
    } catch (error) {
      deleteBtn.disabled = false;
      showMessage(resultMessage, 'error', error.message || 'The clip could not be deleted. Please try again.');
    }
  });

  $('clipAnother').addEventListener('click', () => {
    sealed = null;
    result.hidden = true;
    form.hidden = false;
    textarea.focus();
  });

  // =========================================================
  // Open: show a fingerprint, copy the text without showing it
  // =========================================================
  const copyBtn = $('clipCopy');
  const copyLabel = copyBtn.querySelector('span');
  const openMessage = $('clipOpenMessage');
  let current = null;   // { id, key } from the link
  let unsealed = null;  // the text, held in memory only once decrypted (never put in the page)

  // A text-shaped block of dots, its line widths taken from the fingerprint (which is a hash of
  // the ciphertext, so the shape says nothing about the words).
  function drawMask(fingerprint, bytes) {
    const lines = Math.min(Math.max(Math.ceil(bytes / 60), 1), 6);
    const mask = $('clipMask');
    mask.replaceChildren();
    for (let i = 0; i < lines; i++) {
      const line = document.createElement('span');
      const seed = parseInt(fingerprint.slice(i * 4, i * 4 + 4), 16) / 0xffff;
      line.style.width = `${i === lines - 1 && lines > 1 ? 30 + seed * 40 : 70 + seed * 30}%`;
      mask.appendChild(line);
    }
  }

  async function loadClip(clip) {
    current = clip;
    unsealed = null;
    copyBtn.disabled = true;
    copyLabel.textContent = 'Copy to clipboard';
    hideMessage(openMessage);
    $('clipFingerprint').textContent = 'loading…';
    try {
      const info = await api.clips.info(clip.id);
      $('clipFingerprint').textContent = info.fingerprint.match(/.{4}/g).join(' ');
      $('clipSize').textContent = formatBytes(info.bytes);
      $('clipExpiry').textContent = formatExpiry(info.expiresAt);
      $('clipBurnInfo').textContent = info.burn ? 'deleted from our server' : 'stays until it expires';
      drawMask(info.fingerprint, info.bytes);
      if (info.burn) {
        showMessage(openMessage, 'warning', 'This clip is deleted the moment you copy it. Have somewhere ready to paste it.');
      }
      copyBtn.disabled = false;
    } catch (error) {
      $('clipFingerprint').textContent = 'unavailable';
      $('clipMask').replaceChildren();
      showMessage(openMessage, 'error', error.message || 'This clip could not be loaded.');
    }
  }

  async function unseal() {
    if (unsealed !== null) return unsealed;
    const rawKey = fromBase64url(current.key);
    const opened = await api.clips.open(current.id, await keyCheckOf(rawKey));
    const key = await importKey(rawKey, 'decrypt');
    let plain;
    try {
      plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64url(opened.iv) }, key, fromBase64url(opened.ciphertext));
    } catch {
      const error = new Error('This clip could not be decrypted. Check that you have the whole link.');
      error.fatal = true;
      throw error;
    }
    unsealed = decoder.decode(plain);
    if (opened.burned) $('clipBurnInfo').textContent = 'deleted from our server — this page can still copy it until you leave';
    return unsealed;
  }

  // Older browsers: a hidden, off-screen field, selected and copied, then removed at once.
  function legacyCopy(text) {
    const field = document.createElement('textarea');
    field.value = text;
    field.setAttribute('readonly', '');
    field.setAttribute('aria-hidden', 'true');
    field.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0;';
    document.body.appendChild(field);
    field.select();
    const ok = document.execCommand('copy');
    field.value = '';
    field.remove();
    return ok;
  }

  async function copyText() {
    // Safari only lets a page write to the clipboard during the click itself, so the write
    // starts now and is handed the text as a promise while it is fetched and decrypted.
    const text = unseal();
    if (window.ClipboardItem && navigator.clipboard?.write) {
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then((value) => new Blob([value], { type: 'text/plain' })) })]);
        return;
      } catch (error) {
        await text; // if fetching or decrypting failed, report that instead
        console.warn('Clipboard write refused, trying another way', error);
      }
    }
    const value = await text;
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      if (!legacyCopy(value)) throw new Error('Your browser blocked the clipboard. Click Copy again.');
    }
  }

  copyBtn.addEventListener('click', async () => {
    if (!current) return;
    copyBtn.disabled = true;
    copyLabel.textContent = 'Copying...';
    try {
      await copyText();
      copyLabel.textContent = 'Copied — paste it to view';
      openCard.classList.add('is-copied');
      showMessage(openMessage, 'success', 'Copied to your clipboard. Paste it anywhere (Ctrl+V, or Cmd+V on a Mac) to read it.');
      setTimeout(() => { copyLabel.textContent = 'Copy again'; }, 2500);
      copyBtn.disabled = false;
    } catch (error) {
      copyLabel.textContent = 'Copy to clipboard';
      showMessage(openMessage, 'error', error.message || 'The clip could not be copied.');
      // A clip that is gone, or a link without the right key, can't be retried. A refused
      // clipboard can: the next click copies from memory.
      copyBtn.disabled = Boolean(error.fatal || error.status === 403 || error.status === 404);
    }
  });

  // ---- Which view to show ----
  function render() {
    const clip = parseHash();
    sealCard.hidden = Boolean(clip);
    openCard.hidden = !clip;
    if (clip) {
      document.title = 'Sealed clip — TREEZ AFRICA SYSTEMS';
      loadClip(clip);
    } else {
      document.title = 'Secure Clipboard — TREEZ AFRICA SYSTEMS';
      current = null;
      unsealed = null;
      if (window.location.hash) showMessage(formMessage, 'error', 'That link is incomplete. Ask for the full link, including everything after the #.');
      // The spam check is only needed (and only loaded) for sealing.
      spamCheck ||= api.createSpamCheck($('clipSpamCheck'));
    }
  }

  window.addEventListener('hashchange', render);
  updateCount();
  render();
});
