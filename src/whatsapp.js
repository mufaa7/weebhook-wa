import { config } from './config.js';

const GRAPH_BASE = 'https://graph.facebook.com';

// Kirim balasan teks lewat WhatsApp Cloud API.
export async function sendTextMessage(to, body) {
  const url = `${GRAPH_BASE}/${config.whatsappApiVersion}/${config.whatsappPhoneNumberId}/messages`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.whatsappToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body },
    }),
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`WhatsApp API ${response.status}: ${detail}`);
  }

  return response.json();
}
