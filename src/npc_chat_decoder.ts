/**
 * Fibonacci Hex Decoder for NPC Chat Messages
 * 
 * Decodes hex strings using Fibonacci subtraction modulo 256
 * to produce English text messages.
 */

import { join } from "path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { decodeStatusLine, isStatusLineHex, StatusDecodeResult } from "./repeater_status_decoder.js";

export function decodeNpcChatHex(hexStr: string): string | null {
  // Validate input: hex string with reasonable length (even number of chars)
  if (!hexStr || hexStr.length < 20 || hexStr.length > 200 || hexStr.length % 2 !== 0) {
    return null;
  }

  // Check if it's a valid hex string
  if (!/^[0-9a-fA-F]+$/.test(hexStr)) {
    return null;
  }

  try {
    // Step 1: Convert hex to bytes
    const bytes = Buffer.from(hexStr, 'hex');
    
    // Step 2: Generate Fibonacci sequence (mod 256)
    const fib: number[] = [1, 1];
    while (fib.length < bytes.length) {
      fib.push((fib[fib.length - 1] + fib[fib.length - 2]) % 256);
    }

    // Step 3: Subtract Fibonacci numbers modulo 256
    const decoded = new Uint8Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) {
      decoded[i] = (bytes[i] - fib[i] + 256) % 256;
    }

    // Step 4: Convert to string, handling non-printable chars
    let result = '';
    for (const byte of decoded) {
      if (byte >= 32 && byte <= 126) {
        result += String.fromCharCode(byte);
      } else {
        // Non-printable character - could be padding or corruption
        // We'll include a placeholder or skip
        result += '�';
      }
    }

    // Clean up: remove trailing replacement chars and whitespace
    result = result.replace(/�+$/, '').trim();
    
    // Only return if we got reasonable English text (at least 20 printable chars)
    const printableMatches = result.match(/[A-Za-z0-9\s.,!?']/g);
    const printableCount = printableMatches ? printableMatches.length : 0;
    if (printableCount < 20) {
      return null;
    }

    return result;
  } catch (err) {
    return null;
  }
}

/**
 * Check if a message content looks like an encoded NPC chat message
 * (hex string from "Unknown source")
 */
export function isEncodedNpcMessage(sender: string, content: string): boolean {
  const senderLower = sender.toLowerCase();
  if (!(senderLower === 'unknown source' || senderLower === 'unknown')) {
    return false;
  }
  
  // Extract potential hex from content (might have "source: " prefix, CARRIER tags, or whitespace)
  const hexCandidate = extractHex(content);
  
  return (
    hexCandidate.length >= 20 &&
    hexCandidate.length <= 200 &&
    hexCandidate.length % 2 === 0 &&
    /^[0-9a-fA-F]+$/.test(hexCandidate)
  );
}

/**
 * Extract all hex strings from content (handles multiple hex segments)
 */
export function extractHexSegments(content: string): string[] {
  const cleaned = content.trim()
    .replace(/^source:\s*/i, '')
    .replace(/\s+/g, ' ');
  
  // Find all hex sequences (20-200 chars, even length)
  const hexRegex = /([0-9a-fA-F]{20,200})/g;
  const segments: string[] = [];
  let match;
  while ((match = hexRegex.exec(cleaned)) !== null) {
    const hex = match[1];
    if (hex.length % 2 === 0) {
      segments.push(hex);
    }
  }
  return segments;
}

/**
 * Extract clean hex string from content (legacy - combines all segments)
 */
function extractHex(content: string): string {
  return extractHexSegments(content).join('');
}

/**
 * Try to decode a message if it matches the encoded NPC pattern
 * Returns the decoded text if successful, null otherwise
 */
/**
 * Try to decode a message if it matches the encoded NPC pattern
 * Returns the decoded text if successful, null otherwise
 * Pipeline: Raw hex -> Layer 1 (Fibonacci) -> Layer 2 -> Layer 3 (status lines)
 */
export function tryDecodeNpcMessage(sender: string, content: string): { text: string; layers: DecodedLayer[] } | null {
  const senderLower = sender.toLowerCase();
  if (!(senderLower === 'unknown source' || senderLower === 'unknown')) {
    return null;
  }
  
  // Extract all hex segments from raw content
  const hexSegments = extractHexSegments(content);
  if (hexSegments.length === 0) {
    return null;
  }
  
  // Try each hex segment as Layer 1 (Fibonacci)
  for (const hexStr of hexSegments) {
    const layer2 = decodeNpcChatHex(hexStr);
    if (!layer2) continue;
    
    const layers: DecodedLayer[] = [
      { type: 'L1_fibonacci', hex: hexStr, text: layer2 }
    ];
    
    // Check if Layer 2 output contains a status line header
    const statusMatch = layer2.match(/\[\[CARRIER\s+35\s+35\]\]\s*([0-9a-fA-F]{70})/i);
    if (statusMatch) {
      // Found Layer 3 status line hex - decode it
      const statusHex = statusMatch[1];
      const statusResult = decodeStatusLine(statusHex);
      if (statusResult) {
        const finalText = `[STATUS x=${statusResult.x} y=${statusResult.y}] ${statusResult.plaintext.trim()}`;
        layers.push(
          { type: 'L2_status_header', hex: statusHex, text: `[[CARRIER 35 35]] ${statusHex}` },
          { type: 'L3_status', hex: statusHex, text: statusResult.plaintext.trim(), x: statusResult.x, y: statusResult.y, score: statusResult.score }
        );
        return { text: finalText, layers };
      }
    }
    
    // Check for position-tagged fragments (Layer 2 only, no Layer 3)
    if (layer2.includes('[[CARRIER')) {
      layers.push({ type: 'L2_fragment', text: layer2 });
      return { text: layer2, layers };
    }
    
    // Plain Layer 2 fragment
    if (layer2.length >= 20) {
      layers.push({ type: 'L2_fragment', text: layer2 });
      return { text: layer2, layers };
    }
  }
  
  // Fallback: direct Layer 3 attempt on any 70-char hex segments
  for (const hexStr of hexSegments) {
    if (isStatusLineHex(hexStr)) {
      const statusResult = decodeStatusLine(hexStr);
      if (statusResult) {
        const finalText = `[STATUS x=${statusResult.x} y=${statusResult.y}] ${statusResult.plaintext.trim()}`;
        const layers: DecodedLayer[] = [
          { type: 'L3_status', hex: hexStr, text: statusResult.plaintext.trim(), x: statusResult.x, y: statusResult.y, score: statusResult.score }
        ];
        return { text: finalText, layers };
      }
    }
  }
  
  return null;
}

/**
 * Decoded layer info for storage
 */
export interface DecodedLayer {
  type: 'L1_fibonacci' | 'L2_fragment' | 'L2_status_header' | 'L3_status';
  hex?: string;
  text?: string;
  x?: number;
  y?: number;
  score?: number;
}

/**
 * Saved repeater message entry with full decode pipeline
 */
export interface RepeaterMessage {
  timestamp: string;        // ISO timestamp
  system: string;           // System where received
  poi: string;              // POI where received
  sender: string;           // Original sender (e.g., "Unknown source")
  channel: string;          // Chat channel
  hex: string;              // Original raw hex (Layer 1 input)
  decoded: string;          // Final decoded text (Layer 3 or Layer 2)
  layers: DecodedLayer[];   // Full decode pipeline
}

/**
 * File path for repeater messages
 */
const REPEATER_MESSAGES_FILE = join(process.cwd(), "data", "repeaterMessages.json");

/**
 * Load existing repeater messages from disk
 */
function loadRepeaterMessages(): RepeaterMessage[] {
  try {
    if (existsSync(REPEATER_MESSAGES_FILE)) {
      const content = readFileSync(REPEATER_MESSAGES_FILE, "utf-8");
      return JSON.parse(content) as RepeaterMessage[];
    }
  } catch (err) {
    // Ignore parse errors, start fresh
  }
  return [];
}

/**
 * Save a decoded repeater message to disk
 */
export function saveRepeaterMessage(
  system: string,
  poi: string,
  sender: string,
  channel: string,
  hex: string,
  decoded: string,
  layers: DecodedLayer[] = []
): void {
  try {
    const dir = join(process.cwd(), "data");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    const messages = loadRepeaterMessages();
    
    // Extract clean hex for storage
    const cleanHex = extractHex(hex);
    
    const entry: RepeaterMessage = {
      timestamp: new Date().toISOString(),
      system,
      poi,
      sender,
      channel,
      hex: cleanHex,
      decoded,
      layers,
    };

    messages.push(entry);
    
    // Keep only last 5000 messages to prevent unbounded growth
    const MAX_MESSAGES = 5000;
    const toSave = messages.slice(-MAX_MESSAGES);
    
    const payload = JSON.stringify(toSave, null, 2) + "\n";
    writeFileSync(REPEATER_MESSAGES_FILE, payload, "utf-8");
  } catch (err) {
    console.error("Failed to save repeater message:", err);
  }
}