import { config } from './config.js';
import { SYSTEM_PROMPT } from '../prompts/personality.js';
import { appendMessage, getHistory } from './memory.js';

async function requestCompletion(model, messages) {
  const response = await fetch(`${config.aiBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.aiApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.9,
    }),
  });

  if (!response.ok) {
    const detail = await response.text();
    const err = new Error(`AI ${response.status}: ${detail}`);
    err.status = response.status;
    throw err;
  }

  const data = await response.json();
  const raw = data?.choices?.[0]?.message?.content?.trim();
  if (!raw) throw new Error('Balasan AI kosong.');

  const reply = raw.replace(/^["“”]+|["“”]+$/g, '').replace(/\.+$/, '').trim();
  if (!reply) throw new Error('Balasan AI kosong.');
  return reply;
}

export async function generateReply(waId, userMessage, { images = [], memoryUserText = null } = {}) {
  const past = getHistory(waId);
  const textToStore = memoryUserText ?? userMessage;
  const hasImages = Array.isArray(images) && images.length > 0;

  let reply;
  if (hasImages) {
    const visionModel = config.aiVisionModel || config.aiModel;
    const content = [
      { type: 'text', text: userMessage },
      ...images.map((img) => ({
        type: 'image_url',
        image_url: { url: img.dataUrl, detail: 'low' },
      })),
    ];
    try {
      reply = await requestCompletion(visionModel, [
        { role: 'system', content: SYSTEM_PROMPT },
        ...past,
        { role: 'user', content },
      ]);
    } catch (err) {
      // Jika model/provider tidak mendukung input gambar, fallback ke teks biasa.
      if (err.status && err.status >= 400 && err.status < 500) {
        console.warn('[ai] vision tidak didukung model, fallback ke teks:', err.message.slice(0, 140));
        reply = await requestCompletion(config.aiModel, [
          { role: 'system', content: SYSTEM_PROMPT },
          ...past,
          { role: 'user', content: `${userMessage}\n(catatan: foto belum bisa dilihat sekarang)` },
        ]);
      } else {
        throw err;
      }
    }
  } else {
    reply = await requestCompletion(config.aiModel, [
      { role: 'system', content: SYSTEM_PROMPT },
      ...past,
      { role: 'user', content: userMessage },
    ]);
  }

  appendMessage(waId, 'user', textToStore);
  appendMessage(waId, 'assistant', reply);

  return reply;
}
