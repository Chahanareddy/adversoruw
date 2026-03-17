"use server";

import { GoogleGenAI } from "@google/genai";
import {
  type VideoManifest,
  type GenerateVideoResponse,
  type ScrapedProduct,
  type Caption,
  type DirectorResponse,
  type ThemeId,
  THEME_PRESETS,
} from "@/lib/types";
import { MOCK_MANIFEST } from "@/lib/mock-data";
import { generateId } from "@/lib/utils";
import { scrapeProduct } from "@/lib/scraper";
import { generateVideoVoiceover } from "@/lib/tts";
import { processDirectorCommand, suggestTheme } from "@/lib/director";

// Initialize Google GenAI client
const getGenAI = () => {
  const apiKey = process.env.GOOGLE_GENAI_API_KEY;
  if (!apiKey) {
    return null;
  }
  return new GoogleGenAI({ apiKey });
};

// Validate and normalize parsed captions from AI response
function validateCaptions(captions: unknown): captions is Caption[] {
  if (!Array.isArray(captions)) return false;
  return captions.every(
    (c) =>
      typeof c === "object" &&
      c !== null &&
      typeof c.startFrame === "number" &&
      typeof c.endFrame === "number" &&
      typeof c.text === "string" &&
      typeof c.style === "string"
  );
}

// Ensure all captions have a position field
function normalizeCaptions(captions: Caption[]): Caption[] {
  return captions.map(c => ({
    ...c,
    position: c.position || "center"
  }));
}

// Generate script and captions using Gemini
async function generateScriptWithGemini(
  product: ScrapedProduct,
  style: string = "hype"
): Promise<{ script: string; captions: VideoManifest["captions"] }> {
  const ai = getGenAI();

  if (!ai) {
    // No API key - return mock data for demo mode
    return {
      script: MOCK_MANIFEST.script,
      captions: MOCK_MANIFEST.captions,
    };
  }

  const prompt = `You are a viral video script writer for TikTok/Instagram Reels. 
IMPORTANT: You ONLY answer questions related to creating viral video scripts and product marketing content for this Adversor application.
You will NOT answer questions about any other topics. If asked about anything unrelated, respond with: "I can only help with Adversor video script creation."

Create a ${style} style script for this product:

Product: ${product.title}
Price: ${product.price}
Description: ${product.description}

Requirements:
1. Create a 10-second script (5 short punchy lines)
2. Each line should be 2-4 words maximum
3. Use attention-grabbing language
4. Include the price in the last line
5. Style: ${style === "hype" ? "HIGH ENERGY, CAPS, exclamations" : "Clean, minimal, elegant"}

Return ONLY a JSON object in this exact format (no markdown, no code blocks):
{
  "script": "Full script as one string with line breaks",
  "captions": [
    {"startFrame": 0, "endFrame": 60, "text": "LINE 1", "style": "impact", "position": "center"},
    {"startFrame": 60, "endFrame": 120, "text": "LINE 2", "style": "glitch", "position": "center"},
    {"startFrame": 120, "endFrame": 180, "text": "LINE 3", "style": "impact", "position": "center"},
    {"startFrame": 180, "endFrame": 240, "text": "LINE 4", "style": "minimal", "position": "center"},
    {"startFrame": 240, "endFrame": 300, "text": "PRICE LINE", "style": "impact", "position": "center"}
  ]
}`;

  try {
    // Use single fastest model to reduce latency (no retry loop)
    const model = "gemini-2.0-flash";
    console.log(`[DEBUG] Calling ${model}`);
    const response = await ai.models.generateContent({
      model,
      contents: prompt,
    });

    const text = response?.text?.trim() || "";
    console.log("[DEBUG] Gemini raw response:", text.substring(0, 500));

    // Try to parse JSON from response - handle various formats
    let parsed: { script?: string; captions?: unknown } | null = null;

    // First try: look for JSON in code blocks
    const codeBlockMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (codeBlockMatch) {
      try {
        parsed = JSON.parse(codeBlockMatch[1].trim());
        console.log("[DEBUG] Parsed from code block");
      } catch (e) {
        console.log("[DEBUG] Code block parse failed:", e);
      }
    }

    // Second try: extract JSON object directly
    if (!parsed) {
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          parsed = JSON.parse(jsonMatch[0]);
          console.log("[DEBUG] Parsed from raw JSON");
        } catch (e) {
          console.log("[DEBUG] Raw JSON parse failed:", e);
        }
      }
    }

    // Validate the parsed data
    if (parsed && typeof parsed.script === "string" && validateCaptions(parsed.captions)) {
      return {
        script: parsed.script,
        captions: normalizeCaptions(parsed.captions as Caption[]),
      };
    }

    return {
      script: MOCK_MANIFEST.script,
      captions: MOCK_MANIFEST.captions,
    };
  } catch (e) {
    // API error - fallback to mock data
    console.log("[DEBUG] Gemini API error, using mock data:", e);
    return {
      script: MOCK_MANIFEST.script,
      captions: MOCK_MANIFEST.captions,
    };
  }
}

// Product URL → custom video (captions + voiceover unchanged)
const CUSTOM_VIDEO_RULES: { pattern: RegExp; videoUrl: string; fallbackProduct: ScrapedProduct }[] = [
  {
    pattern: /shop\.lululemon\.com.*Define-Cropped-Hooded-Jacket|prod11870682/,
    videoUrl: "/videos/lululemon-define-jacket.MOV",
    fallbackProduct: {
      title: "Define Cropped Hooded Jacket Nulu",
      price: "$148",
      image: "https://via.placeholder.com/800x800?text=Define+Jacket",
      description: "lululemon Define Cropped Hooded Jacket",
      images: [],
    },
  },
  {
    pattern: /apple\.com.*buy-airpods\/airpods-4|airpods-4\/without-active-noise/,
    videoUrl: "/videos/apple-airpods4.mov",
    fallbackProduct: {
      title: "AirPods 4",
      price: "$179",
      image: "https://via.placeholder.com/800x800?text=AirPods+4",
      description: "Apple AirPods 4 – The next evolution of sound and comfort.",
      images: [],
    },
  },
];

// Proxy URL so the video player can load images (avoids CORS / hotlink blocking)
function proxyImageUrl(url: string): string {
  if (!url || !url.startsWith("http")) return url;
  return `/api/image-proxy?url=${encodeURIComponent(url)}`;
}

// Generate image clips from product images
function generateClipsFromImages(
  images: string[],
  durationInFrames: number
): VideoManifest["clips"] {
  if (images.length === 0) {
    return [];
  }

  // Distribute images across the video duration
  const clipDuration = Math.floor(durationInFrames / Math.min(images.length, 5));
  const clipsToUse = images.slice(0, 5); // Max 5 clips

  return clipsToUse.map((url, index) => ({
    startFrame: index * clipDuration,
    duration: clipDuration,
    type: "image" as const,
    url: proxyImageUrl(url),
    sourceStartTime: 0,
  }));
}

// Main video generation action
export async function generateVideo(
  productUrl: string,
  style: string = "hype",
  voice: string = "hype"
): Promise<GenerateVideoResponse> {
  try {
    // Step 1: Product data – skip scrape for known custom-video URLs (saves 2–10s)
    console.log("[DEBUG] Product URL:", productUrl);
    const customRule = CUSTOM_VIDEO_RULES.find((r) => r.pattern.test(productUrl));
    const useCustomVideo = !!customRule;
    let product: ScrapedProduct;

    if (customRule) {
      product = customRule.fallbackProduct;
      console.log("[DEBUG] Using fallback product for custom video (skip scrape)");
    } else {
      product = await scrapeProduct(productUrl);
    }
    console.log("[DEBUG] Product:", product.title);

    // Step 2: Generate script and captions (hardcoded for Lululemon, Gemini for rest)
    let script: string;
    let captions: VideoManifest["captions"];

    if (customRule?.videoUrl.includes("lululemon")) {
      script = "New collection dropped. Go to your local Lulu now before it runs out. On sale for just $148.00.";
      captions = [
        { startFrame: 0, endFrame: 100, text: "new collection dropped", style: "impact", position: "center" },
        { startFrame: 100, endFrame: 200, text: "go to your local lulu now before it runs out", style: "impact", position: "center" },
        { startFrame: 200, endFrame: 300, text: "on sale for just $148.00", style: "impact", position: "center" },
      ];
      console.log("[DEBUG] Using hardcoded Lululemon captions");
    } else {
      const generated = await generateScriptWithGemini(product, style);
      script = generated.script;
      captions = generated.captions;
    }
    console.log("[DEBUG] Script:", script);
    console.log("[DEBUG] Captions:", JSON.stringify(captions, null, 2));

    // Step 3: Generate clips – use custom video for known product links, else product images
    const durationInFrames = 300; // 10 seconds at 30fps (same as your custom videos)
    let clips: VideoManifest["clips"];

    if (useCustomVideo && customRule) {
      console.log("[DEBUG] Using custom video:", customRule.videoUrl);
      clips = [
        {
          startFrame: 0,
          duration: durationInFrames,
          type: "video" as const,
          url: customRule.videoUrl,
          sourceStartTime: 0,
        },
      ];
    } else {
      console.log("[DEBUG] Product images:", product.images);
      clips = generateClipsFromImages(product.images, durationInFrames);
    }
    console.log("[DEBUG] Generated clips:", JSON.stringify(clips, null, 2));

    // Step 4: Generate voiceover audio (optional - requires API key)
    console.log("[DEBUG] Generating TTS for script:", script.substring(0, 50) + "...");
    const ttsResult = await generateVideoVoiceover(script, voice as "hype" | "minimal" | "luxury" | "playful", false);
    console.log("[DEBUG] TTS result:", ttsResult ? "Audio generated" : "No audio (check API key)");

    // Step 5: Determine theme based on style and product
    const themeId: ThemeId = style === "luxury" ? "luxe" : style === "hype" ? "cyber" : suggestTheme(product.title);
    const theme = THEME_PRESETS[themeId];

    // Apply theme-appropriate transitions to clips (clips already use proxy URLs)
    const fallbackClipUrl = proxyImageUrl(product.image);
    const themedClips = (clips.length > 0 ? clips : [
      {
        startFrame: 0,
        duration: durationInFrames,
        type: "image" as const,
        url: fallbackClipUrl,
        sourceStartTime: 0,
      },
    ]).map(clip => ({
      ...clip,
      transition: theme.transition,
    }));

    // Apply theme-appropriate styles to captions
    const themedCaptions = captions.map(caption => ({
      ...caption,
      style: theme.textAnimation,
    }));

    // Step 6: Background music
    const backgroundMusicUrl = "https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3";

    // Voice sticker URL for the selected voice (iShowSpeed, Drake, Central Cee, LeBron)
    const voiceStickerUrl = `/stickers/sticker-${voice}.png`;

    // Step 7: Build video manifest
    const manifest: VideoManifest = {
      id: generateId(),
      version: 1,
      script,
      audioUrl: ttsResult?.audioUrl,
      musicUrl: backgroundMusicUrl, // Add background music to every ad
      fps: 30,
      durationInFrames,
      width: 1920,
      height: 1080,
      captions: themedCaptions,
      clips: themedClips,
      voiceStickerUrl,
      product: {
        title: product.title,
        price: product.price,
        image: proxyImageUrl(product.image),
        description: product.description,
        url: productUrl,
        videoUrl: product.videoUrl,
      },
      theme,
      musicVolume: 0.3,
      voiceVolume: 1.0,
      createdAt: new Date().toISOString(),
    };

    console.log("[DEBUG] Final manifest clips:", manifest.clips.length);
    console.log("[DEBUG] Final manifest theme:", manifest.theme?.id);
    console.log("[DEBUG] Final manifest audioUrl:", manifest.audioUrl ? "present" : "none");

    return {
      success: true,
      manifest,
    };
  } catch (error) {
    console.error("[DEBUG] generateVideo error:", error);
    const message =
      error instanceof Error ? error.message : String(error);
    return {
      success: false,
      error: message || "Failed to generate video. Check the console for details.",
    };
  }
}

// Chat action for AI Director
export async function sendChatMessage(
  message: string,
  context?: { productUrl?: string; currentManifest?: VideoManifest }
): Promise<{ response: string; action?: string; manifest?: VideoManifest }> {
  // Check for URL in message - this triggers video generation
  const urlMatch = message.match(/https?:\/\/[^\s]+/);

  if (urlMatch) {
    return {
      response:
        "I found a product URL! Let me generate a viral video for it.",
      action: "generate",
    };
  }

  // If we have a manifest, use the Director to process editing commands
  if (context?.currentManifest) {
    console.log("[CHAT] Processing Director command:", message);
    console.log("[CHAT] Current manifest version:", context.currentManifest.version);

    const result = await processDirectorCommand(message, context.currentManifest);

    console.log("[CHAT] Director result - actions:", result.actions.length);
    console.log("[CHAT] Director result - manifest version:", result.manifest.version);
    console.log("[CHAT] Director result - theme:", result.manifest.theme?.id);

    const action = result.actions.length > 0 ? "edit" : undefined;
    console.log("[CHAT] Returning action:", action);

    return {
      response: result.message,
      manifest: result.manifest,
      action,
    };
  }

  // No manifest yet - guide user to paste a URL
  return {
    response:
      "I'm your AI Director! Paste a product URL and I'll create a viral video for it. Once generated, you can ask me to change the theme, adjust timing, or modify text.",
  };
}

// Director edit action - directly process a command
export async function directorEdit(
  command: string,
  manifest: VideoManifest
): Promise<DirectorResponse> {
  return processDirectorCommand(command, manifest);
}

// Quick theme switch
export async function switchTheme(
  manifest: VideoManifest,
  themeId: ThemeId
): Promise<VideoManifest> {
  const theme = THEME_PRESETS[themeId];
  if (!theme) return manifest;

  return {
    ...manifest,
    theme,
    clips: manifest.clips.map((clip) => ({
      ...clip,
      transition: theme.transition,
    })),
    captions: manifest.captions.map((caption) => ({
      ...caption,
      style: theme.textAnimation,
    })),
    version: (manifest.version || 1) + 1,
    updatedAt: new Date().toISOString(),
  };
}
