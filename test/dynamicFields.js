const chai = require('chai')
chai.Should()

const { FromPgn, toPgn } = require('../dist/index')

// Key / length / value records decode as canboat decodes them
// (decode_dynamic_field_value in crates/canboat/src/engine/decode.rs); each
// expected value below is what canboat prints for the same message.
function decode(line) {
  return new FromPgn({ useCamel: true }).parseString(line).fields
}

describe('dynamic field values', () => {
  // B&G key-value data: Race Timer -300000 ms, Trip 2 Time all ones (unset),
  // Rudder Angle -1000 x 0.0001 rad, Altitude with length 0, and a Target
  // Boat Speed of length 2 that the message cuts off after one byte.
  const bandg = decode(
    '2024-01-01T00:00:00.000Z,3,130824,16,255,23,7d,99,75,40,20,6c,fb,ff,0b,41,ff,ff,ff,ff,0b,20,18,fc,00,00,7d,20,50'
  )

  it('decodes each value as its key says', () => {
    bandg.list[0].should.deep.equal({
      key: 'Race Timer',
      length: 4,
      value: -300
    })
    bandg.list[2].should.deep.equal({
      key: 'Rudder Angle',
      length: 2,
      value: -0.1
    })
  })

  it('leaves out a top-of-range value: it is not available', () => {
    bandg.list[1].should.deep.equal({ key: 'Trip 2 Time', length: 4 })
    // Rudder Angle, signed 16 bits: 0x7fff, 0x7ffe and 0x7ffd are not
    // available, out of range and reserved; 0x7ffc is a reading.
    decode(
      '2026-09-24T00:00:00.000Z,3,130824,16,255,18,7d,99,0b,20,ff,7f,0b,20,fe,7f,0b,20,fd,7f,0b,20,fc,7f'
    )
      .list.map((r) => r.value)
      .should.deep.equal([undefined, undefined, undefined, 3.2764])
  })

  it('leaves out a value of length 0', () => {
    bandg.list[3].should.deep.equal({ key: 'Altitude', length: 0 })
  })

  it('leaves out a value the message ends in', () => {
    bandg.list[4].should.deep.equal({ key: 'Target Boat Speed', length: 2 })
    bandg.list.should.have.length(5)
  })

  it('gives the rest of the message for a key it does not know', () => {
    const fields = decode(
      '2024-01-01T00:00:01.000Z,3,130845,2,255,14,41,9f,ff,ff,01,ff,07,45,00,01,2d,7d,10,14'
    )
    fields.key.should.equal(17671)
    fields.value.should.equal('2D 7D 10 14')
  })

  it('decodes a bit-field value into its named bits', () => {
    // Key 2332, Wind mode (BITLOOKUP SIMNET_AP_WIND_MODE), as canboat prints
    // it: 0x01 is Apparent; in 0x1c bit 2 is Auto and bits 3 and 4 have no
    // name, so they are given as their values.
    const line = (v) =>
      `2024-01-01T00:00:01.000Z,3,130845,2,255,11,41,9f,ff,ff,01,ff,1c,09,00,01,${v}`
    decode(line('01')).value.should.deep.equal(['Apparent'])
    decode(line('1c')).value.should.deep.equal(['Auto', 8, 16])
  })

  it('encodes a decoded bit-field value back to the same bits', () => {
    const line = (v) =>
      `2024-01-01T00:00:01.000Z,3,130845,2,255,11,41,9f,ff,ff,01,ff,1c,09,00,01,${v}`
    for (const v of ['01', '1c']) {
      const pgn = new FromPgn({ useCamel: true }).parseString(line(v))
      Buffer.from(toPgn(pgn))
        .toString('hex')
        .should.equal(line(v).split(',').slice(6).join(''))
    }
  })

  it('gives a bit-field value as its bitmask without enum names', () => {
    new FromPgn({ useCamel: true, resolveEnums: false })
      .parseString(
        '2024-01-01T00:00:01.000Z,3,130845,2,255,11,41,9f,ff,ff,01,ff,1c,09,00,01,1c'
      )
      .fields.value.should.equal(0x1c)
  })

  it('keeps every bit of a 64-bit bit-field value, with and without names', () => {
    // Key 32789, Alert bits (64 bits): bits 0 and 56, past what a number
    // holds exactly, so without names the mask is given as its digits.
    const line =
      '2024-01-01T00:00:01.000Z,3,130845,2,255,18,41,9f,ff,ff,01,ff,15,80,00,01,01,00,00,00,00,00,00,01'
    const bytes = line.split(',').slice(6).join('')
    const named = new FromPgn({ useCamel: true }).parseString(line)
    named.fields.value.should.deep.equal([
      'No GPS fix',
      'Wind sensor battery low'
    ])
    Buffer.from(toPgn(named)).toString('hex').should.equal(bytes)
    const mask = new FromPgn({
      useCamel: true,
      resolveEnums: false
    }).parseString(line)
    mask.fields.value.should.equal('72057594037927937')
    Buffer.from(toPgn(mask)).toString('hex').should.equal(bytes)
  })

  it('keeps every bit of a 56-bit bit-field value', () => {
    // 130846 takes the value's width from its length: 7 bytes of Alert
    // bits, bits 0 and 54, past what a number holds exactly.
    const msg = (value) => ({
      pgn: 130846,
      prio: 3,
      src: 2,
      dst: 255,
      fields: {
        manufacturerCode: 'Simrad',
        industryCode: 'Marine Industry',
        address: 255,
        networkGroup: 1,
        key: 'Alert bits',
        length: 7,
        value
      }
    })
    for (const v of [[1, 2 ** 54], '18014398509481985']) {
      Buffer.from(toPgn(msg(v)))
        .toString('hex')
        .should.equal('419fffff01ff158000ff0701000000000040')
    }
    ;(() => toPgn(msg([2 ** 56]))).should.throw(/Invalid bit/)
    // A mask the width cannot hold is refused, as a number or digits.
    for (const v of ['72057594037927937', 2 ** 56 + 2]) {
      ;(() => toPgn(msg(v))).should.throw(/does not fit 56 bits/)
    }
    // A mask is not negative.
    ;(() => toPgn(msg(-1))).should.throw(/does not fit 56 bits/)
    ;(() => toPgn(msg('-1'))).should.throw(/not a whole number/)
  })

  it('round-trips a bit-field record wider than its key', () => {
    // 130846 Wind mode (8 bits) in a 2-byte record: bit 9 is past the key's
    // width but inside the record's, so the decoder gives it and the
    // encoder takes it back.
    const line =
      '2024-01-01T00:00:01.000Z,3,130846,2,255,13,41,9f,ff,ff,01,ff,1c,09,00,ff,02,01,02'
    const pgn = new FromPgn({ useCamel: true }).parseString(line)
    pgn.fields.value.should.deep.equal(['Apparent', 512])
    Buffer.from(toPgn(pgn))
      .toString('hex')
      .should.equal(line.split(',').slice(6).join(''))
  })

  it('refuses a bit-field mask outside the width', () => {
    const pgn = new FromPgn({ useCamel: true }).parseString(
      '2024-01-01T00:00:01.000Z,3,130845,2,255,11,41,9f,ff,ff,01,ff,1c,09,00,01,01'
    )
    for (const v of [256, -1, '256']) {
      pgn.fields.value = v
      ;(() => toPgn(pgn)).should.throw(/does not fit 8 bits/)
    }
    pgn.fields.value = 0x1c
    Buffer.from(toPgn(pgn))
      .toString('hex')
      .should.equal('419fffff01ff1c0900011c')
  })

  it('refuses a 64-bit bit-field mask outside the width', () => {
    const pgn = new FromPgn({ useCamel: true }).parseString(
      '2024-01-01T00:00:01.000Z,3,130845,2,255,18,41,9f,ff,ff,01,ff,15,80,00,01,01,00,00,00,00,00,00,01'
    )
    for (const v of [-1, 1.5, 2 ** 64, '18446744073709551616']) {
      pgn.fields.value = v
      ;(() => toPgn(pgn)).should.throw(/does not fit 64 bits/)
    }
    pgn.fields.value = '18446744073709551615'
    Buffer.from(toPgn(pgn))
      .toString('hex')
      .should.equal('419fffff01ff15800001ffffffffffffffff')
  })

  it('refuses a bit-field mask as text that is not its digits', () => {
    const pgn = new FromPgn({ useCamel: true }).parseString(
      '2024-01-01T00:00:01.000Z,3,130845,2,255,11,41,9f,ff,ff,01,ff,1c,09,00,01,01'
    )
    for (const v of ['1e3', '1.00000000000000001', 'Sideways']) {
      pgn.fields.value = v
      ;(() => toPgn(pgn)).should.throw(/not a whole number/)
    }
    // Digits, and hex bytes as the decoder gave them before.
    for (const v of ['28', '1C']) {
      pgn.fields.value = v
      Buffer.from(toPgn(pgn))
        .toString('hex')
        .should.equal('419fffff01ff1c0900011c')
    }
  })

  it('writes a bit-field value of any width exactly, and refuses one too wide', () => {
    const msg = (length, value) => ({
      pgn: 130846,
      prio: 3,
      src: 2,
      dst: 255,
      fields: {
        manufacturerCode: 'Simrad',
        industryCode: 'Marine Industry',
        address: 255,
        networkGroup: 1,
        key: 'Wind mode',
        length,
        value
      }
    })
    const hex = (length, value) =>
      Buffer.from(toPgn(msg(length, value)))
        .toString('hex')
        .slice(20)
    // 6 bytes: bit 47 fits, 2 ** 48 does not.
    hex(6, 2 ** 47).should.equal('06000000000080')
    ;(() => toPgn(msg(6, 2 ** 48))).should.throw(/does not fit 48 bits/)
    // 9 bytes: bit 64 is past 64 bits, still written.
    hex(9, [1, 2 ** 64]).should.equal('09010000000000000001')
    // A whole number from 1e21 up, which prints as 1e+21, is a mask too.
    hex(9, 1e21).should.equal('090000a0dec5adc93536')
  })

  it('writes a wide count given as its digits exactly', () => {
    // 130833 Memory Capacity, a 64-bit count: 2 ** 53 + 1 as a number
    // would round to 2 ** 53.
    Buffer.from(
      toPgn({
        pgn: 130833,
        prio: 3,
        src: 2,
        dst: 255,
        fields: {
          manufacturerCode: 'Maretron',
          industryCode: 'Marine Industry',
          memoryCapacity: '9007199254740993',
          memoryUsed: 1
        }
      })
    )
      .toString('hex')
      .should.equal('8998ff01000000000020000100000000000000')
    // Checked against the field's range like any count: it is unsigned.
    ;(() =>
      toPgn({
        pgn: 130833,
        prio: 3,
        src: 2,
        dst: 255,
        fields: {
          manufacturerCode: 'Maretron',
          industryCode: 'Marine Industry',
          memoryCapacity: '-9007199254740993',
          memoryUsed: 1
        }
      })).should.throw(/outside its range/)
    // The bound is exact too: 2 ** 64 - 1 fits, 2 ** 64 does not.
    const capacity = (v) =>
      toPgn({
        pgn: 130833,
        prio: 3,
        src: 2,
        dst: 255,
        fields: {
          manufacturerCode: 'Maretron',
          industryCode: 'Marine Industry',
          memoryCapacity: v,
          memoryUsed: 1
        }
      })
    Buffer.from(capacity('18446744073709551615'))
      .toString('hex')
      .should.equal('8998ffffffffffffffffff0100000000000000')
    ;(() => capacity('18446744073709551616')).should.throw(/outside its range/)
  })

  it('sets a bit given twice once, and refuses a value that is not a bit', () => {
    const pgn = new FromPgn({ useCamel: true }).parseString(
      '2024-01-01T00:00:01.000Z,3,130845,2,255,11,41,9f,ff,ff,01,ff,1c,09,00,01,01'
    )
    for (const v of [
      [1, 1],
      ['Apparent', 1]
    ]) {
      pgn.fields.value = v
      Buffer.from(toPgn(pgn))
        .toString('hex')
        .should.equal('419fffff01ff1c09000101')
    }
    pgn.fields.value = [3]
    ;(() => toPgn(pgn)).should.throw(/Invalid bit/)
    pgn.fields.value = [256]
    ;(() => toPgn(pgn)).should.throw(/Invalid bit/)
  })

  it('refuses a bit-field bit it has no name for', () => {
    const pgn = new FromPgn({ useCamel: true }).parseString(
      '2024-01-01T00:00:01.000Z,3,130845,2,255,11,41,9f,ff,ff,01,ff,1c,09,00,01,01'
    )
    pgn.fields.value = ['Sideways']
    ;(() => toPgn(pgn)).should.throw(/Invalid bit/)
  })

  it('takes the record header off a length that counts it', () => {
    // Navico object dump records (not Section 10, which canboat 10 reads as
    // the settings dump): length 5 is a class byte, a 16-bit data
    // type and 2 value bytes; length 3 leaves no value; length 1, shorter
    // than the header, takes the rest of the message.
    const fields = decode(
      '2024-01-01T00:00:02.000Z,3,130822,3,255,30,13,99,00,c6,00,05,01,00,00,ff,ff,ff,00,00,05,00,01,00,34,12,03,00,02,00,01,00,03,00,aa,bb'
    )
    fields.list
      .map((r) => r.value)
      .should.deep.equal(['34 12', undefined, 'AA BB'])
  })

  it('encodes each record of a repeating set against its own key, from SI', () => {
    const data = toPgn({
      pgn: 130824,
      prio: 7,
      src: 16,
      dst: 255,
      fields: {
        manufacturerCode: 'B & G',
        industryCode: 'Marine Industry',
        list: [
          { key: 'Target Boat Speed', length: 2, value: 0.8 },
          { key: 'Polar Performance', length: 2, value: 0.1 }
        ]
      }
    })
    Buffer.from(data).toString('hex').should.equal('7d997d2050007c206400')
  })

  it('scales a number written as text as it does a number', () => {
    const encode = (value) =>
      Buffer.from(
        toPgn({
          pgn: 130824,
          prio: 7,
          src: 16,
          dst: 255,
          fields: {
            manufacturerCode: 'B & G',
            industryCode: 'Marine Industry',
            list: [{ key: 'Rudder Angle', length: 2, value }]
          }
        })
      ).toString('hex')
    encode('-0.1').should.equal(encode(-0.1))
    encode(-0.1).should.equal('7d990b2018fc')
  })

  it('encodes the hex bytes of a key it has no type for, and refuses junk', () => {
    const msg = (value) => ({
      pgn: 130845,
      prio: 3,
      src: 2,
      dst: 255,
      fields: {
        manufacturerCode: 'Simrad',
        industryCode: 'Marine Industry',
        address: 255,
        instance: null, // not available: 0xff, as source
        networkGroup: 'Default',
        source: null,
        key: 17671,
        operation: 'Set',
        value
      }
    })
    Buffer.from(toPgn(msg('2d 7d 10 14')))
      .toString('hex')
      .should.equal('419fffff01ff074500012d7d1014')
    ;(() => toPgn(msg('banana'))).should.throw(
      "Invalid value for key 17671: 'banana'"
    )
  })
})
