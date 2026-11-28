// import { pipeline } from '@huggingface/transformers';

export interface EmbeddingProvider {
  embed(text: string): Promise<number[]>;
}

export class NoOpEmbedder implements EmbeddingProvider {
  async embed(text: string): Promise<number[]> {
    console.error("Using NoOpEmbedder. Semantic search will not work effectively.");
    return new Array(384).fill(0);
  }
}

export class LocalEmbedder implements EmbeddingProvider {
  private pipe: any;

  async init() {
    if (!this.pipe) {
      // quantized: true is the default, loads ~23MB model
      // Dynamic import to avoid sharp dependency if not used or broken
      const { pipeline, env } = await import('@huggingface/transformers');
      // EMBEDDING_MODEL must produce 384-dim vectors (vec tables are float[384]),
      // e.g. Xenova/paraphrase-multilingual-MiniLM-L12-v2 for non-English memories.
      // Changing it on an existing database requires re-embedding stored memories.
      const model = process.env.EMBEDDING_MODEL || 'Xenova/all-MiniLM-L6-v2';
      const dtype = process.env.EMBEDDING_DTYPE; // e.g. "q8", "fp32"
      if (process.env.EMBEDDING_CACHE_DIR) env.cacheDir = process.env.EMBEDDING_CACHE_DIR;
      this.pipe = await pipeline('feature-extraction', model, dtype ? { dtype: dtype as any } : undefined);
    }
  }

  async embed(text: string): Promise<number[]> {
    if (!this.pipe) await this.init();
    
    const result = await this.pipe(text, { pooling: 'mean', normalize: true });
    // result is a Tensor { data: Float32Array(...) }
    return Array.from(result.data);
  }
}

let globalEmbedder: EmbeddingProvider | null = null;

export const getEmbedder = (): EmbeddingProvider => {
    if (!globalEmbedder) {
        if (process.env.TEST_MODE === 'true') {
            globalEmbedder = new NoOpEmbedder();
        } else {
            // Switch to LocalEmbedder
            // console.error("Initializing Local Embeddings (all-MiniLM-L6-v2)...");
            globalEmbedder = new LocalEmbedder();
        }
    }
    return globalEmbedder;
};
