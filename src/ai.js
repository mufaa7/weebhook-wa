import { config } from './config.js';
import { SYSTEM_PROMPT } from '../prompts/personality.js';
import { appendMessage, getHistory } from './memory.js';

export async function generateReply(waId, userMessage) {
  const past = getHistory(waId);

  const response = await fetch(`${config.aiBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.aiApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: config.aiModel,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        ...past,
        { role: 'user', content: userMessage },
      ],
      temperature: 0.9,
    }),
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`AI ${response.status}: ${detail}`);
  }

  const data = await response.json();
  const raw = data?.choices?.[0]?.message?.content?.trim();
  if (!raw) throw new Error('Balasan AI kosong.');

  const reply = raw.replace(/^["“”]+|["“”]+$/g, '').replace(/\.+$/, '').trim();
  if (!reply) throw new Error('Balasan AI kosong.');

  appendMessage(waId, 'user', userMessage);
  appendMessage(waId, 'assistant', reply);

  return reply;
}
