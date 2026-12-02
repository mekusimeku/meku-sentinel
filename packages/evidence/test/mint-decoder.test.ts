/**
 * UNIT tests: the self-contained mint decoder versus account buffers built with the OFFICIAL @solana/spl-token SDK
 * (dev dependency only; never shipped). Covers SPL Token, Token-2022 without extensions, every decoded extension,
 * unknown extensions, NOT_MINT / NOT_TOKEN_PROGRAM, malformed TLV, uninitialized and bad option tags.
 */
import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_SIZE,
  AccountState,
  DefaultAccountStateLayout,
  ExtensionType,
  getExtensionTypes,
  getMintLen,
  getTransferFeeConfig,
  GroupMemberPointerLayout,
  GroupPointerLayout,
  InterestBearingMintConfigStateLayout,
  MetadataPointerLayout,
  MINT_SIZE,
  MintCloseAuthorityLayout,
  MintLayout,
  MULTISIG_SIZE,
  PausableConfigLayout,
  PermanentDelegateLayout,
  PermissionedBurnLayout,
  ScaledUiAmountConfigLayout,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  TransferFeeConfigLayout,
  TransferHookLayout,
  unpackMint,
} from '@solana/spl-token';
import { SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID as T22 } from '@sentinel/contracts';
import { decodeMintAccount, EXTENSION_TYPE_NAMES, f64ToExactDecimal } from '../src/mint-decoder';
import { addr, decodeKey } from './fixtures/world';

type PK = typeof TOKEN_PROGRAM_ID;
const PublicKey = TOKEN_PROGRAM_ID.constructor as unknown as new (v: Uint8Array | string) => PK;
const pk = (seed: number): PK => new PublicKey(decodeKey(addr(seed)));
const ZERO = new PublicKey(new Uint8Array(32));

function baseMint(o: { mintAuthority?: PK | null; freezeAuthority?: PK | null; supply?: bigint; decimals?: number; isInitialized?: boolean; len?: number } = {}): Buffer {
  const buf = Buffer.alloc(o.len ?? MINT_SIZE);
  MintLayout.encode(
    {
      mintAuthorityOption: o.mintAuthority ? 1 : 0,
      mintAuthority: o.mintAuthority ?? ZERO,
      supply: o.supply ?? 123_456_789_000_000n,
      decimals: o.decimals ?? 6,
      isInitialized: o.isInitialized ?? true,
      freezeAuthorityOption: o.freezeAuthority ? 1 : 0,
      freezeAuthority: o.freezeAuthority ?? ZERO,
    },
    buf,
  );
  return buf;
}

/** Token-2022 mint with TLV extensions, laid out exactly as getMintLen() sizes it. */
function mint2022(exts: Array<{ type: ExtensionType | number; value: Buffer }>, base: Parameters<typeof baseMint>[0] = {}, lenOverride?: number): Buffer {
  const known = exts.filter((e) => e.type in ExtensionType && e.type !== ExtensionType.TokenMetadata).map((e) => e.type as ExtensionType);
  const variable = exts.filter((e) => !(e.type in ExtensionType) || e.type === ExtensionType.TokenMetadata).reduce((n, e) => n + 4 + e.value.length, 0);
  const len = lenOverride ?? (known.length ? getMintLen(known) + variable : 166 + variable);
  const buf = baseMint({ ...base, len });
  buf[ACCOUNT_SIZE] = 1; // AccountType::Mint
  let off = ACCOUNT_SIZE + 1;
  for (const e of exts) {
    buf.writeUInt16LE(e.type, off);
    buf.writeUInt16LE(e.value.length, off + 2);
    e.value.copy(buf, off + 4);
    off += 4 + e.value.length;
  }
  return buf;
}

function enc<T>(layout: { span: number; encode(v: T, b: Buffer): number }, v: T): Buffer {
  const b = Buffer.alloc(layout.span);
  layout.encode(v, b);
  return b;
}

const u8 = (b: Buffer): Uint8Array => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

describe('program ids and extension discriminators match the official SDK', () => {
  it('program ids', () => {
    expect(TOKEN_PROGRAM_ID.toBase58()).toBe(SPL_TOKEN_PROGRAM_ID);
    expect(TOKEN_2022_PROGRAM_ID.toBase58()).toBe(T22);
  });
  it('every SDK ExtensionType has the same name in our table', () => {
    for (const [name, value] of Object.entries(ExtensionType)) {
      if (typeof value !== 'number' || value === 0) continue;
      expect(EXTENSION_TYPE_NAMES[value], name).toBe(name);
    }
  });
});

describe('SPL Token mints (official MintLayout)', () => {
  it('decodes authorities, supply and decimals; cross-checked with unpackMint', () => {
    const buf = baseMint({ mintAuthority: pk(11), freezeAuthority: pk(12), supply: 18_446_744_073_709_551_615n, decimals: 9 });
    const d = decodeMintAccount(SPL_TOKEN_PROGRAM_ID, u8(buf));
    const sdk = unpackMint(pk(1), { data: buf, owner: TOKEN_PROGRAM_ID, lamports: 1, executable: false } as never, TOKEN_PROGRAM_ID);
    expect(d.state).toBe('MINT');
    expect(d.program).toBe('SPL_TOKEN');
    expect(d.supplyRaw).toBe(sdk.supply.toString());
    expect(d.supplyRaw).toBe('18446744073709551615');
    expect(d.decimals).toBe(sdk.decimals);
    expect(d.mintAuthority).toBe(sdk.mintAuthority?.toBase58());
    expect(d.freezeAuthority).toBe(sdk.freezeAuthority?.toBase58());
    expect(d.extensions).toEqual([]);
  });
  it('null authorities', () => {
    const d = decodeMintAccount(SPL_TOKEN_PROGRAM_ID, u8(baseMint()));
    expect(d.mintAuthority).toBeNull();
    expect(d.freezeAuthority).toBeNull();
  });
  it('uninitialized mint', () => {
    expect(decodeMintAccount(SPL_TOKEN_PROGRAM_ID, u8(baseMint({ isInitialized: false }))).state).toBe('UNINITIALIZED');
    expect(decodeMintAccount(SPL_TOKEN_PROGRAM_ID, new Uint8Array(82)).state).toBe('UNINITIALIZED');
  });
  it('isInitialized > 1 and bad COption tags are INVALID_LAYOUT', () => {
    const a = baseMint();
    a[45] = 2;
    expect(decodeMintAccount(SPL_TOKEN_PROGRAM_ID, u8(a)).state).toBe('INVALID_LAYOUT');
    const b = baseMint();
    b.writeUInt32LE(2, 0);
    expect(decodeMintAccount(SPL_TOKEN_PROGRAM_ID, u8(b)).state).toBe('INVALID_LAYOUT');
    const c = baseMint();
    c.writeUInt32LE(0x0100, 46);
    expect(decodeMintAccount(SPL_TOKEN_PROGRAM_ID, u8(c)).state).toBe('INVALID_LAYOUT');
  });
  it('token accounts (165) and multisigs (355) are NOT_MINT; other sizes INVALID_LAYOUT', () => {
    expect(decodeMintAccount(SPL_TOKEN_PROGRAM_ID, new Uint8Array(ACCOUNT_SIZE)).state).toBe('NOT_MINT');
    expect(decodeMintAccount(SPL_TOKEN_PROGRAM_ID, new Uint8Array(MULTISIG_SIZE)).state).toBe('NOT_MINT');
    expect(decodeMintAccount(SPL_TOKEN_PROGRAM_ID, new Uint8Array(83)).state).toBe('INVALID_LAYOUT');
    expect(decodeMintAccount(SPL_TOKEN_PROGRAM_ID, new Uint8Array(0)).state).toBe('INVALID_LAYOUT');
  });
  it('non-token owners are NOT_TOKEN_PROGRAM', () => {
    const d = decodeMintAccount('11111111111111111111111111111111', u8(baseMint()));
    expect(d.state).toBe('NOT_TOKEN_PROGRAM');
    expect(d.ownerProgram).toBe('11111111111111111111111111111111');
  });
});

describe('Token-2022 mints (official layouts + getMintLen)', () => {
  const owner = T22;
  it('plain 82-byte Token-2022 mint has no extensions', () => {
    const d = decodeMintAccount(owner, u8(baseMint({ mintAuthority: pk(5) })));
    expect(d).toMatchObject({ state: 'MINT', program: 'TOKEN_2022', extensions: [], mintAuthority: addr(5) });
  });

  it('TransferFeeConfig details match getTransferFeeConfig()', () => {
    const value = enc(TransferFeeConfigLayout, {
      transferFeeConfigAuthority: pk(21),
      withdrawWithheldAuthority: ZERO,
      withheldAmount: 77n,
      olderTransferFee: { epoch: 600n, maximumFee: 5_000_000n, transferFeeBasisPoints: 25 },
      newerTransferFee: { epoch: 601n, maximumFee: 18_446_744_073_709_551_615n, transferFeeBasisPoints: 500 },
    });
    const buf = mint2022([{ type: ExtensionType.TransferFeeConfig, value }]);
    expect(buf.length).toBe(getMintLen([ExtensionType.TransferFeeConfig]));
    const sdk = unpackMint(pk(1), { data: buf, owner: TOKEN_2022_PROGRAM_ID, lamports: 1, executable: false } as never, TOKEN_2022_PROGRAM_ID);
    const cfg = getTransferFeeConfig(sdk);
    const d = decodeMintAccount(owner, u8(buf));
    expect(d.state).toBe('MINT');
    expect(getExtensionTypes(sdk.tlvData)).toEqual(d.extensions.map((e) => e.type));
    expect(d.extensions[0]).toEqual({
      type: 1,
      name: 'TransferFeeConfig',
      known: true,
      detail: {
        transferFeeConfigAuthority: cfg?.transferFeeConfigAuthority.toBase58(),
        withdrawWithheldAuthority: null,
        withheldAmount: '77',
        olderTransferFeeEpoch: '600',
        olderMaximumFee: '5000000',
        olderTransferFeeBasisPoints: 25,
        newerTransferFeeEpoch: '601',
        newerMaximumFee: '18446744073709551615',
        newerTransferFeeBasisPoints: cfg?.newerTransferFee.transferFeeBasisPoints,
      },
    });
  });

  const single: Array<[string, ExtensionType, () => Buffer, Record<string, unknown>]> = [
    ['MintCloseAuthority', ExtensionType.MintCloseAuthority, () => enc(MintCloseAuthorityLayout, { closeAuthority: pk(31) }), { closeAuthority: addr(31) }],
    ['DefaultAccountState(Frozen)', ExtensionType.DefaultAccountState, () => enc(DefaultAccountStateLayout, { state: AccountState.Frozen }), { state: 'Frozen' }],
    ['DefaultAccountState(Initialized)', ExtensionType.DefaultAccountState, () => enc(DefaultAccountStateLayout, { state: AccountState.Initialized }), { state: 'Initialized' }],
    ['NonTransferable', ExtensionType.NonTransferable, () => Buffer.alloc(0), {}],
    [
      'InterestBearingConfig',
      ExtensionType.InterestBearingConfig,
      () => enc(InterestBearingMintConfigStateLayout, { rateAuthority: pk(32), initializationTimestamp: 1_700_000_000 as unknown as bigint, preUpdateAverageRate: -15, lastUpdateTimestamp: 1_790_000_000 as unknown as bigint, currentRate: 250 }) /* SDK ns64 layout encodes JS numbers */,
      { rateAuthority: addr(32), initializationTimestamp: '1700000000', preUpdateAverageRateBps: -15, lastUpdateTimestamp: '1790000000', currentRateBps: 250 },
    ],
    ['PermanentDelegate', ExtensionType.PermanentDelegate, () => enc(PermanentDelegateLayout, { delegate: pk(33) }), { delegate: addr(33) }],
    ['PermanentDelegate(zero => null)', ExtensionType.PermanentDelegate, () => enc(PermanentDelegateLayout, { delegate: ZERO }), { delegate: null }],
    ['TransferHook', ExtensionType.TransferHook, () => enc(TransferHookLayout, { authority: pk(34), programId: pk(35) }), { authority: addr(34), programId: addr(35) }],
    ['TransferHook(no program)', ExtensionType.TransferHook, () => enc(TransferHookLayout, { authority: ZERO, programId: ZERO }), { authority: null, programId: null }],
    ['MetadataPointer', ExtensionType.MetadataPointer, () => enc(MetadataPointerLayout, { authority: pk(36), metadataAddress: pk(37) }), { authority: addr(36), metadataAddress: addr(37) }],
    ['GroupPointer', ExtensionType.GroupPointer, () => enc(GroupPointerLayout, { authority: pk(38), groupAddress: pk(39) }), { authority: addr(38), groupAddress: addr(39) }],
    ['GroupMemberPointer', ExtensionType.GroupMemberPointer, () => enc(GroupMemberPointerLayout, { authority: ZERO, memberAddress: pk(40) }), { authority: null, memberAddress: addr(40) }],
    ['PausableConfig(paused)', ExtensionType.PausableConfig, () => enc(PausableConfigLayout, { authority: pk(41), paused: true }), { authority: addr(41), paused: true }],
    ['PausableConfig(running)', ExtensionType.PausableConfig, () => enc(PausableConfigLayout, { authority: pk(41), paused: false }), { authority: addr(41), paused: false }],
    ['PermissionedBurn', ExtensionType.PermissionedBurn, () => enc(PermissionedBurnLayout, { authority: pk(42) }), { authority: addr(42) }],
    [
      'ScaledUiAmountConfig',
      ExtensionType.ScaledUiAmountConfig,
      () => enc(ScaledUiAmountConfigLayout, { authority: pk(43), multiplier: 1.5, newMultiplierEffectiveTimestamp: 1_800_000_000n, newMultiplier: 0.1 }),
      { authority: addr(43), multiplier: '1.5', newMultiplierEffectiveTimestamp: '1800000000', newMultiplier: '0.1000000000000000055511151231257827021181583404541015625' },
    ],
  ];

  it.each(single)('%s', (_label, type, value, detail) => {
    const buf = mint2022([{ type, value: value() }], { mintAuthority: pk(7) });
    expect(buf.length).toBe(getMintLen([type]));
    const sdk = unpackMint(pk(1), { data: buf, owner: TOKEN_2022_PROGRAM_ID, lamports: 1, executable: false } as never, TOKEN_2022_PROGRAM_ID);
    const d = decodeMintAccount(owner, u8(buf));
    expect(d.state).toBe('MINT');
    expect(d.mintAuthority).toBe(sdk.mintAuthority?.toBase58());
    expect(d.supplyRaw).toBe(sdk.supply.toString());
    expect(d.extensions.map((e) => e.type)).toEqual(getExtensionTypes(sdk.tlvData));
    expect(d.extensions[0]?.known).toBe(true);
    expect(d.extensions[0]?.name).toBe(ExtensionType[type]);
    expect(d.extensions[0]?.detail).toEqual(detail);
  });

  it('ConfidentialTransferMint, TokenGroup, TokenGroupMember (manual Pod encoding, SDK-provided sizes)', () => {
    const ctm = Buffer.concat([Buffer.from(decodeKey(addr(80))), Buffer.from([1]), Buffer.alloc(32)]);
    const grp = Buffer.alloc(80);
    Buffer.from(decodeKey(addr(81))).copy(grp, 0);
    Buffer.from(decodeKey(addr(1))).copy(grp, 32);
    grp.writeBigUInt64LE(7n, 64);
    grp.writeBigUInt64LE(100n, 72);
    const mem = Buffer.alloc(72);
    Buffer.from(decodeKey(addr(1))).copy(mem, 0);
    Buffer.from(decodeKey(addr(82))).copy(mem, 32);
    mem.writeBigUInt64LE(3n, 64);
    const exts = [
      { type: ExtensionType.ConfidentialTransferMint, value: ctm },
      { type: ExtensionType.TokenGroup, value: grp },
      { type: ExtensionType.TokenGroupMember, value: mem },
    ];
    const buf = mint2022(exts);
    expect(buf.length).toBe(getMintLen(exts.map((e) => e.type)));
    const d = decodeMintAccount(owner, u8(buf));
    expect(d.state).toBe('MINT');
    expect(d.extensions.map((e) => e.detail)).toEqual([
      { authority: addr(80), autoApproveNewAccounts: true, auditorElgamalPubkeyPresent: false },
      { updateAuthority: addr(81), groupMint: addr(1), size: '7', maxSize: '100' },
      { memberMint: addr(1), group: addr(82), memberNumber: '3' },
    ]);
  });

  it('several extensions together keep TLV order', () => {
    const exts = [
      { type: ExtensionType.MintCloseAuthority, value: enc(MintCloseAuthorityLayout, { closeAuthority: pk(50) }) },
      { type: ExtensionType.PermanentDelegate, value: enc(PermanentDelegateLayout, { delegate: pk(51) }) },
      { type: ExtensionType.DefaultAccountState, value: enc(DefaultAccountStateLayout, { state: AccountState.Initialized }) },
    ];
    const buf = mint2022(exts);
    expect(buf.length).toBe(getMintLen(exts.map((e) => e.type)));
    const d = decodeMintAccount(owner, u8(buf));
    expect(d.extensions.map((e) => e.name)).toEqual(['MintCloseAuthority', 'PermanentDelegate', 'DefaultAccountState']);
  });

  it('TokenMetadata (variable length) with hostile text is decoded and sanitized', () => {
    const str = (s: string): Buffer => {
      const b = Buffer.from(s, 'utf8');
      const l = Buffer.alloc(4);
      l.writeUInt32LE(b.length);
      return Buffer.concat([l, b]);
    };
    const pairs = Buffer.alloc(4);
    pairs.writeUInt32LE(0);
    const value = Buffer.concat([Buffer.from(decodeKey(addr(60))), Buffer.from(decodeKey(addr(1))), str('Good<script>alert(1)</script>\u0007Coin'), str('GOOD\u202E'), str('https://example.invalid/meta.json'), pairs]);
    const buf = mint2022([{ type: ExtensionType.MetadataPointer, value: enc(MetadataPointerLayout, { authority: pk(60), metadataAddress: pk(1) }) }, { type: ExtensionType.TokenMetadata, value }]);
    const d = decodeMintAccount(owner, u8(buf));
    expect(d.state).toBe('MINT');
    const md = d.extensions.find((e) => e.type === 19);
    expect(md?.detail).toEqual({ updateAuthority: addr(60), metadataMint: addr(1), name: 'Good script alert(1) /script Coin', symbol: 'GOOD', uriLength: 33, additionalMetadataCount: 0 });
  });

  it('unknown extension types are reported with known=false', () => {
    const buf = mint2022([{ type: 64000, value: Buffer.from([1, 2, 3, 4]) }]);
    const d = decodeMintAccount(owner, u8(buf));
    expect(d.state).toBe('MINT');
    expect(d.extensions).toEqual([{ type: 64000, name: 'Unknown', known: false, detail: { valueLength: 4 } }]);
  });

  it('Uninitialized (0) type terminates the TLV region; trailing single byte tolerated', () => {
    const buf = mint2022([{ type: ExtensionType.PermanentDelegate, value: enc(PermanentDelegateLayout, { delegate: pk(70) }) }], {}, 166 + 36 + 9);
    expect(decodeMintAccount(owner, u8(buf)).extensions).toHaveLength(1);
    const odd = mint2022([{ type: ExtensionType.PermanentDelegate, value: enc(PermanentDelegateLayout, { delegate: pk(70) }) }], {}, 166 + 36 + 1);
    expect(decodeMintAccount(owner, u8(odd)).state).toBe('MINT');
  });

  it('malformed TLV is INVALID_LAYOUT (overrun, truncated length, wrong fixed size, duplicates, bad bool/state)', () => {
    const overrun = mint2022([{ type: ExtensionType.PermanentDelegate, value: Buffer.alloc(32) }]);
    overrun.writeUInt16LE(200, ACCOUNT_SIZE + 1 + 2);
    expect(decodeMintAccount(owner, u8(overrun)).state).toBe('INVALID_LAYOUT');

    const truncated = Buffer.concat([mint2022([]), Buffer.from([12, 0, 5])]);
    expect(decodeMintAccount(owner, u8(truncated)).state).toBe('INVALID_LAYOUT');

    const wrongSize = mint2022([{ type: ExtensionType.PermanentDelegate, value: Buffer.alloc(31) }]);
    expect(decodeMintAccount(owner, u8(wrongSize)).state).toBe('INVALID_LAYOUT');

    const dup = mint2022(
      [
        { type: ExtensionType.NonTransferable, value: Buffer.alloc(0) },
        { type: ExtensionType.NonTransferable, value: Buffer.alloc(0) },
      ],
      {},
      166 + 4 + 4,
    );
    expect(decodeMintAccount(owner, u8(dup)).state).toBe('INVALID_LAYOUT');

    const badBool = mint2022([{ type: ExtensionType.PausableConfig, value: Buffer.concat([Buffer.alloc(32), Buffer.from([7])]) }]);
    expect(decodeMintAccount(owner, u8(badBool)).state).toBe('INVALID_LAYOUT');

    const badState = mint2022([{ type: ExtensionType.DefaultAccountState, value: Buffer.from([9]) }]);
    expect(decodeMintAccount(owner, u8(badState)).state).toBe('INVALID_LAYOUT');
  });

  it('account type byte: Account (2) => NOT_MINT; 0 or other => INVALID_LAYOUT; non-zero padding => INVALID_LAYOUT', () => {
    const acct = mint2022([{ type: ExtensionType.NonTransferable, value: Buffer.alloc(0) }]);
    acct[ACCOUNT_SIZE] = 2;
    expect(decodeMintAccount(owner, u8(acct)).state).toBe('NOT_MINT');
    const zero = mint2022([{ type: ExtensionType.NonTransferable, value: Buffer.alloc(0) }]);
    zero[ACCOUNT_SIZE] = 0;
    expect(decodeMintAccount(owner, u8(zero)).state).toBe('INVALID_LAYOUT');
    const pad = mint2022([{ type: ExtensionType.NonTransferable, value: Buffer.alloc(0) }]);
    pad[100] = 1;
    expect(decodeMintAccount(owner, u8(pad)).state).toBe('INVALID_LAYOUT');
  });

  it('sizes 165 / 355 are NOT_MINT and 83..165 INVALID_LAYOUT for Token-2022', () => {
    expect(decodeMintAccount(owner, new Uint8Array(ACCOUNT_SIZE)).state).toBe('NOT_MINT');
    expect(decodeMintAccount(owner, new Uint8Array(MULTISIG_SIZE)).state).toBe('NOT_MINT');
    expect(decodeMintAccount(owner, u8(baseMint({ len: 120 }))).state).toBe('INVALID_LAYOUT');
    expect(decodeMintAccount(owner, u8(baseMint({ len: 164 }))).state).toBe('INVALID_LAYOUT');
  });

  it('uninitialized Token-2022 mint with extensions space', () => {
    const buf = mint2022([{ type: ExtensionType.NonTransferable, value: Buffer.alloc(0) }], { isInitialized: false });
    expect(decodeMintAccount(owner, u8(buf)).state).toBe('UNINITIALIZED');
  });
});

describe('f64 exact rendering (no float arithmetic on the value)', () => {
  const view = (x: number): DataView => {
    const dv = new DataView(new ArrayBuffer(8));
    dv.setFloat64(0, x, true);
    return dv;
  };
  it.each([
    [1.5, '1.5'],
    [2, '2'],
    [0, '0'],
    [-0.25, '-0.25'],
    [Number.POSITIVE_INFINITY, 'Infinity'],
    [Number.NaN, 'NaN'],
  ])('%s', (x, s) => {
    expect(f64ToExactDecimal(view(x), 0)).toBe(s);
  });
});
