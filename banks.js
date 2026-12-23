// Thai banks for the console: name, logo, and the spellings seen in saved data.
//
// `name` is what gets saved when an admin picks the bank. For the banks players
// can type in LINE it is the same name the Worker saves (BANK_ALIASES in
// cloudflare-worker/src/queueHandler.ts). bank-picker-harness.mjs checks this.
//
// Logos: github.com/omise/banks-logo (MIT, see bank-logos/LICENSE).
import baac from './bank-logos/baac.svg?inline';
import bay from './bank-logos/bay.svg?inline';
import bbl from './bank-logos/bbl.svg?inline';
import bnp from './bank-logos/bnp.svg?inline';
import boa from './bank-logos/boa.svg?inline';
import cacib from './bank-logos/cacib.svg?inline';
import cimb from './bank-logos/cimb.svg?inline';
import citi from './bank-logos/citi.svg?inline';
import db from './bank-logos/db.svg?inline';
import ghb from './bank-logos/ghb.svg?inline';
import gsb from './bank-logos/gsb.webp?inline';
import hsbc from './bank-logos/hsbc.svg?inline';
import ibank from './bank-logos/ibank.svg?inline';
import icbc from './bank-logos/icbc.svg?inline';
import jpm from './bank-logos/jpm.svg?inline';
import kbank from './bank-logos/kbank.svg?inline';
import kk from './bank-logos/kk.svg?inline';
import ktb from './bank-logos/ktb.svg?inline';
import lhb from './bank-logos/lhb.svg?inline';
import mb from './bank-logos/mb.svg?inline';
import mega from './bank-logos/mega.svg?inline';
import mufg from './bank-logos/mufg.svg?inline';
import sc from './bank-logos/sc.svg?inline';
import scb from './bank-logos/scb.svg?inline';
import smbc from './bank-logos/smbc.svg?inline';
import tcrb from './bank-logos/tcrb.svg?inline';
import tisco from './bank-logos/tisco.svg?inline';
import ttb from './bank-logos/ttb.svg?inline';
import uob from './bank-logos/uob.svg?inline';
import { BANK_LIST, matchBank } from './bankList.js';

const LOGOS = {
  baac, bay, bbl, bnp, boa, cacib, cimb, citi, db, ghb, gsb, hsbc, ibank, icbc, jpm, kbank, kk, ktb,
  lhb, mb, mega, mufg, sc, scb, smbc, tcrb, tisco, ttb, uob,
};

export const BANKS = BANK_LIST.map(b => ({ ...b, logo: LOGOS[b.id] }));
export const bankOf = (name) => {
  const hit = matchBank(name);
  return hit ? BANKS.find(b => b.id === hit.id) : null;
};
