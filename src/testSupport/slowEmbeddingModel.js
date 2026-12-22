// A small stand-in for the built-in embedding model, for tests that need the
// native runtime busy at a known moment. It runs in the real worker on the real
// ONNX runtime. The work grows with the cube of the text length: a few words
// take milliseconds, a longer text takes seconds.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Just enough of the protobuf wire format to write an ONNX graph.
const varint = value => {
  const bytes = [];
  for (; value > 127; value = Math.floor(value / 128)) bytes.push((value & 127) | 128);
  return Buffer.from([...bytes, value]);
};
const int = (field, value) => Buffer.concat([varint(field << 3), varint(value)]);
const block = (field, ...parts) => {
  const body = Buffer.concat(parts.map(part => Buffer.from(part)));
  return Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);
};
const node = (op, inputs, output, attributes = {}) => block(1,
  ...inputs.map(name => block(1, name)), block(2, output), block(4, op),
  ...Object.entries(attributes).map(([name, value]) => block(5, block(1, name), int(3, value), int(20, 2))));
const FLOAT = 1, INT64 = 7;
const integers = (name, values) => {
  const data = Buffer.alloc(8 * values.length);
  values.forEach((value, index) => data.writeBigInt64LE(BigInt(value), 8 * index));
  return block(5, int(1, values.length), int(2, INT64), block(8, name), block(9, data));
};
const tensor = (field, name, type, dimensions) => block(field, block(1, name), block(2, block(1, int(1, type),
  block(2, ...dimensions.map(size => block(1, typeof size === 'string' ? block(2, size) : int(1, size)))))));

const HIDDEN = 384, MULTIPLICATIONS = 40, SIZE_PER_TOKEN = 40;

function model() {
  const nodes = [
    node('Cast', ['input_ids'], 'ids', { to: FLOAT }),
    // A square matrix of zeros whose side is the number of tokens × SIZE_PER_TOKEN.
    node('Shape', ['input_ids'], 'shape'),
    node('Gather', ['shape', 'one'], 'tokens', { axis: 0 }),
    node('Mul', ['tokens', 'scale'], 'side'),
    node('Concat', ['side', 'side'], 'square', { axis: 0 }),
    node('ReduceMin', ['ids'], 'least', { keepdims: 0 }),
    node('Sub', ['least', 'least'], 'zero'),
    node('Expand', ['zero', 'square'], 'step0'),
  ];
  for (let index = 0; index < MULTIPLICATIONS; index++) nodes.push(node('MatMul', [`step${index}`, 'step0'], `step${index + 1}`));
  nodes.push(
    node('ReduceMax', [`step${MULTIPLICATIONS}`], 'result', { keepdims: 0 }),
    node('Unsqueeze', ['ids', 'two'], 'column'),
    node('Expand', ['column', 'wide'], 'states'),
    node('Add', ['states', 'result'], 'last_hidden_state'),
  );
  const graph = block(7, ...nodes, block(2, 'slow'),
    integers('one', [1]), integers('two', [2]), integers('scale', [SIZE_PER_TOKEN]), integers('wide', [1, 1, HIDDEN]),
    tensor(11, 'input_ids', INT64, ['batch', 'sequence']), tensor(11, 'attention_mask', INT64, ['batch', 'sequence']),
    tensor(12, 'last_hidden_state', FLOAT, ['batch', 'sequence', HIDDEN]));
  return Buffer.concat([int(1, 8), graph, block(8, block(1, ''), int(2, 13))]);
}

/** Writes the model into `directory`, for MELO_EMBED_MODEL_DIR. */
export async function writeSlowEmbeddingModel(directory) {
  await mkdir(join(directory, 'onnx'), { recursive: true });
  const json = (name, value) => writeFile(join(directory, name), JSON.stringify(value));
  await writeFile(join(directory, 'onnx/model_quantized.onnx'), model());
  await json('melo-manifest.json', {});
  await json('config.json', { model_type: 'bert', architectures: ['BertModel'], hidden_size: HIDDEN });
  await json('tokenizer_config.json', { tokenizer_class: 'BertTokenizer', unk_token: '[UNK]', pad_token: '[PAD]', model_max_length: 512 });
  await json('tokenizer.json', {
    version: '1.0', added_tokens: [], normalizer: null, pre_tokenizer: { type: 'Whitespace' }, post_processor: null, decoder: null,
    model: { type: 'WordLevel', vocab: { '[PAD]': 0, '[UNK]': 1 }, unk_token: '[UNK]' },
  });
}
