import * as cheerio from "cheerio";
import type { ScrapedProduct } from "./types";

// Type alias for cheerio loaded document
type CheerioDoc = ReturnType<typeof cheerio.load>;

// Default fallback product when scraping fails
const FALLBACK_PRODUCT: ScrapedProduct = {
  title: "Product",
  price: "$0.00",
  image: "https://via.placeholder.com/800x800?text=Product",
  description: "Product description not available",
  images: [],
};

// Resolve relative image URLs to absolute so they load in the video
function resolveImageUrl(pageUrl: string, imgUrl: string): string {
  if (!imgUrl || imgUrl.startsWith("data:")) return imgUrl;
  try {
    return new URL(imgUrl, pageUrl).href;
  } catch {
    return imgUrl;
  }
}

const SCRAPE_TIMEOUT_MS = 10_000; // 10s max so generation doesn't hang

// Fetch HTML content from URL with timeout and browser-like headers
async function fetchHTML(url: string): Promise<string> {
  const userAgents = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  ];

  let lastError: Error | null = null;

  for (const userAgent of userAgents) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), SCRAPE_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: {
          "User-Agent": userAgent,
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Cache-Control": "no-cache",
          "Sec-Fetch-Dest": "document",
          "Sec-Fetch-Mode": "navigate",
        },
        redirect: "follow",
      });
      clearTimeout(timeoutId);

      if (response.ok) {
        return response.text();
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (e) {
      clearTimeout(timeoutId);
      lastError = e instanceof Error ? e : new Error(String(e));
    }
  }

  throw lastError || new Error("Failed to fetch URL");
}

// Extract product data from JSON-LD schema
function extractJsonLd($: CheerioDoc): Partial<ScrapedProduct> | null {
  const result: Partial<ScrapedProduct> = {};

  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const json = JSON.parse($(el).html() || "{}");
      const items = Array.isArray(json) ? json : [json];

      for (const item of items) {
        if (item["@type"] === "Product" || item["@type"]?.includes("Product")) {
          result.title = item.name || result.title;
          result.description = item.description || result.description;

          // Handle image
          if (item.image) {
            if (typeof item.image === "string") {
              result.image = item.image;
              result.images = [item.image];
            } else if (Array.isArray(item.image)) {
              result.images = item.image;
              result.image = item.image[0];
            } else if (item.image.url) {
              result.image = item.image.url;
              result.images = [item.image.url];
            }
          }

          // Handle price
          if (item.offers) {
            const offer = Array.isArray(item.offers)
              ? item.offers[0]
              : item.offers;
            if (offer.price) {
              const currency = offer.priceCurrency || "USD";
              const symbol = currency === "USD" ? "$" : currency + " ";
              result.price = `${symbol}${parseFloat(offer.price).toFixed(2)}`;
            }
          }
        }
      }
    } catch {
      // Invalid JSON, continue
    }
  });

  return Object.keys(result).length > 0 ? result : null;
}

// Extract product data from Open Graph and meta tags
function extractMetaTags($: CheerioDoc): Partial<ScrapedProduct> {
  const result: Partial<ScrapedProduct> = {};
  const images: string[] = [];

  // Open Graph tags
  result.title =
    $('meta[property="og:title"]').attr("content") ||
    $('meta[name="og:title"]').attr("content");

  result.description =
    $('meta[property="og:description"]').attr("content") ||
    $('meta[name="og:description"]').attr("content") ||
    $('meta[name="description"]').attr("content");

  const ogImage =
    $('meta[property="og:image"]').attr("content") ||
    $('meta[name="og:image"]').attr("content");
  if (ogImage) {
    images.push(ogImage);
    result.image = ogImage;
  }

  // Product-specific meta tags
  const productPrice =
    $('meta[property="product:price:amount"]').attr("content") ||
    $('meta[property="og:price:amount"]').attr("content");
  const productCurrency =
    $('meta[property="product:price:currency"]').attr("content") ||
    $('meta[property="og:price:currency"]').attr("content") ||
    "USD";

  if (productPrice) {
    const symbol = productCurrency === "USD" ? "$" : productCurrency + " ";
    result.price = `${symbol}${parseFloat(productPrice).toFixed(2)}`;
  }

  // Collect all images
  $('meta[property="og:image"]').each((_, el) => {
    const src = $(el).attr("content");
    if (src && !images.includes(src)) images.push(src);
  });

  if (images.length > 0) {
    result.images = images;
  }

  return result;
}

// Extract product data from page content
function extractFromContent($: CheerioDoc): Partial<ScrapedProduct> {
  const result: Partial<ScrapedProduct> = {};
  const images: string[] = [];

  // Title fallbacks
  if (!result.title) {
    result.title =
      $("h1").first().text().trim() ||
      $("title").text().trim().split("|")[0].trim() ||
      $('[class*="product-title"]').first().text().trim() ||
      $('[class*="product_title"]').first().text().trim();
  }

  // Price detection
  const priceSelectors = [
    '[class*="price"]:not([class*="compare"])',
    '[data-price]',
    '[itemprop="price"]',
    ".product-price",
    ".Price",
    "#price",
  ];

  for (const selector of priceSelectors) {
    const priceEl = $(selector).first();
    const priceText = priceEl.attr("content") || priceEl.text();
    const priceMatch = priceText?.match(/[\$£€]?\s*(\d+[.,]\d{2})/);
    if (priceMatch) {
      const hasSymbol = /[\$£€]/.test(priceText || "");
      result.price = hasSymbol ? priceMatch[0] : `$${priceMatch[1]}`;
      break;
    }
  }

  // Helper: get first URL from srcset (e.g. "url 1x, url2 2x" or "url 100w")
  const getFirstSrcFromSrcset = (srcset: string | undefined): string | null => {
    if (!srcset) return null;
    const first = srcset.split(",")[0]?.trim();
    if (!first) return null;
    const url = first.split(/\s+/)[0]?.trim();
    return url || null;
  };

  // Image extraction – product/gallery first, then main content, then any img
  const imageSelectors = [
    '[class*="product"] img',
    '[class*="gallery"] img',
    '[class*="carousel"] img',
    '[data-zoom]',
    'img[itemprop="image"]',
    ".product-image img",
    "#product-image",
    "main img",
    "[role=main] img",
    "article img",
    "img[src]", // fallback: any img with src
  ];

  for (const selector of imageSelectors) {
    $(selector).each((_, el) => {
      const src =
        $(el).attr("data-src") ||
        $(el).attr("data-lazy-src") ||
        getFirstSrcFromSrcset($(el).attr("data-srcset") || $(el).attr("srcset")) ||
        $(el).attr("src");
      if (src && !src.includes("icon") && !src.includes("logo") && !src.includes("avatar") && !src.includes("1x1")) {
        const fullSrc = src.startsWith("//") ? `https:${src}` : src;
        if (!images.includes(fullSrc)) {
          images.push(fullSrc);
        }
      }
    });
  }

  if (images.length > 0) {
    result.images = images;
    result.image = images[0];
  }

  // Description fallback
  if (!result.description) {
    result.description =
      $('[class*="description"]').first().text().trim().slice(0, 500) ||
      $('[itemprop="description"]').text().trim().slice(0, 500) ||
      $("p").first().text().trim().slice(0, 500);
  }

  return result;
}

// Main scraping function - works with any product page (HTML + JSON-LD / meta / content)
export async function scrapeProduct(url: string): Promise<ScrapedProduct> {
  console.log("[SCRAPER] Starting scrape for:", url);
  try {
    new URL(url); // validate URL

    // Fetch and parse HTML
    console.log("[SCRAPER] Fetching HTML...");
    const html = await fetchHTML(url);
    console.log("[SCRAPER] HTML length:", html.length);
    const $ = cheerio.load(html);

    // Combine data from multiple sources
    const jsonLdData = extractJsonLd($) || {};
    const metaData = extractMetaTags($);
    const contentData = extractFromContent($);

    console.log("[SCRAPER] JSON-LD data:", JSON.stringify(jsonLdData, null, 2));
    console.log("[SCRAPER] Meta data images:", metaData.images?.length || 0);
    console.log("[SCRAPER] Content data images:", contentData.images?.length || 0);

    // Merge with priority: JSON-LD > Meta > Content > Fallback
    const mergedImages = [
      ...new Set([
        ...(jsonLdData.images || []),
        ...(metaData.images || []),
        ...(contentData.images || []),
      ]),
    ];
    const singleImage =
      jsonLdData.image ||
      metaData.image ||
      contentData.image;
    if (singleImage && !mergedImages.includes(singleImage)) {
      mergedImages.unshift(singleImage);
    }

    const product: ScrapedProduct = {
      title:
        jsonLdData.title ||
        metaData.title ||
        contentData.title ||
        FALLBACK_PRODUCT.title,
      price:
        jsonLdData.price ||
        metaData.price ||
        contentData.price ||
        FALLBACK_PRODUCT.price,
      image:
        jsonLdData.image ||
        metaData.image ||
        contentData.image ||
        FALLBACK_PRODUCT.image,
      description:
        jsonLdData.description ||
        metaData.description ||
        contentData.description ||
        FALLBACK_PRODUCT.description,
      images: mergedImages,
    };

    // Resolve all image URLs to absolute (fixes relative paths like /media/photo.jpg)
    const baseUrl = url;
    product.image = resolveImageUrl(baseUrl, product.image);
    product.images = product.images
      .map((img) => resolveImageUrl(baseUrl, img))
      .filter((href) => href && href.startsWith("http"));

    // Ensure we have at least one image for the video
    if (product.images.length === 0 && product.image && product.image.startsWith("http")) {
      product.images = [product.image];
    }
    if (product.images.length === 0) {
      product.images = [FALLBACK_PRODUCT.image];
      product.image = FALLBACK_PRODUCT.image;
    }

    console.log("[SCRAPER] Final product:", product.title);
    console.log("[SCRAPER] Final images:", product.images);
    return product;
  } catch (error) {
    console.error("[SCRAPER] Scraping error:", error);

    // Try to at least extract hostname for title
    let hostname = "Unknown";
    try {
      hostname = new URL(url).hostname.replace("www.", "");
    } catch {}

    // Return a product with styled placeholder that includes the brand
    return {
      title: `Product from ${hostname}`,
      price: "$0.00",
      image: `https://placehold.co/800x800/1a1a2e/ccff00?text=${encodeURIComponent(hostname)}`,
      description: `Product from ${hostname}. The site may block automated access or not expose product data.`,
      images: [`https://placehold.co/800x800/1a1a2e/ccff00?text=${encodeURIComponent(hostname)}`],
    };
  }
}

// Create product from direct image URLs (for when scraping fails)
export function createProductFromImages(
  title: string,
  price: string,
  images: string[]
): ScrapedProduct {
  return {
    title,
    price,
    image: images[0] || FALLBACK_PRODUCT.image,
    description: `Custom product: ${title}`,
    images,
  };
}
