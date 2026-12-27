    .text
    .global __start
    .global _start

.macro WRITE32 addr, value
    lrw r0, \addr
    lrw r1, \value
    st.w r1, (r0, 0)
.endm

.macro EXPECT32 addr, expected
    lrw r0, \addr
    ld.w r1, (r0, 0)
    lrw r2, \expected
    cmpne r1, r2
    bt fail
.endm

.macro READ_TIME reg
    lrw r0, 0x14000004
    ld.w \reg, (r0, 0)
.endm

.macro WAIT_REL_US base, delay
1:
    lrw r0, 0x14000004
    ld.w r1, (r0, 0)
    subu r1, \base
    lrw r2, \delay
    cmplt r1, r2
    bt 1b
.endm

__start:
_start:
    /* Reset status is inactive for all three channels. */
    EXPECT32 0x140c0010, 0x00000000
    EXPECT32 0x140c0030, 0x00000000
    EXPECT32 0x140c0050, 0x00000000

    /* PWM0 continuous: 10 ms period, 2.5 ms first phase, first phase high. */
    WRITE32 0x140c0008, 240000
    WRITE32 0x140c000c, 60000
    WRITE32 0x140c0000, 0x00000121
    READ_TIME r3

    WAIT_REL_US r3, 1000
    EXPECT32 0x140c0010, 0x00000300
    EXPECT32 0x140c0030, 0x00000000
    EXPECT32 0x140c0050, 0x00000000

    WAIT_REL_US r3, 4000
    EXPECT32 0x140c0010, 0x00000100

    /* Request the continuous update before the first 10 ms boundary. */
    WAIT_REL_US r3, 5000
    WRITE32 0x140c0008, 144000
    WRITE32 0x140c000c, 120000
    WRITE32 0x140c0000, 0x00000125

    /* The updated 6 ms period and 5 ms first phase begin at the boundary. */
    WAIT_REL_US r3, 11000
    EXPECT32 0x140c0010, 0x00000300
    WAIT_REL_US r3, 14500
    EXPECT32 0x140c0010, 0x00000300
    WAIT_REL_US r3, 15500
    EXPECT32 0x140c0010, 0x00000100

    /* Soft reset leaves the inactive output high. */
    WRITE32 0x140c0000, 0x00000322
    EXPECT32 0x140c0010, 0x00000200

    /* PWM1 one-shot: two 2 ms periods with a 1 ms high first phase. */
    WRITE32 0x140c0024, 2
    WRITE32 0x140c0028, 48000
    WRITE32 0x140c002c, 24000
    WRITE32 0x140c0020, 0x00000111
    READ_TIME r4

    WAIT_REL_US r4, 500
    EXPECT32 0x140c0030, 0x00000300
    WAIT_REL_US r4, 1500
    EXPECT32 0x140c0030, 0x00000100
    WAIT_REL_US r4, 2500
    EXPECT32 0x140c0030, 0x00000300
    WAIT_REL_US r4, 4500
    EXPECT32 0x140c0030, 0x00000000
    EXPECT32 0x140c0010, 0x00000200

pass:
    lrw r0, 0x14100000
    movi r1, 1
    st.w r1, (r0, 0)
1:
    br 1b

fail:
    lrw r0, 0x14100000
    movi r1, 2
    st.w r1, (r0, 0)
1:
    br 1b
