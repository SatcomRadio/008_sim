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

.macro WAIT_ABS_US deadline
1:
    lrw r0, 0x14000004
    ld.w r1, (r0, 0)
    lrw r2, \deadline
    cmplt r1, r2
    bt 1b
.endm

__start:
_start:
    /* GPIOB7 PTT: falling edge, low/falling polarity, debounce, enable. */
    WRITE32 0x14100038, 0x00000080
    WRITE32 0x1410003c, 0x00000000
    WRITE32 0x14100048, 0x00000080
    WRITE32 0x14100030, 0x00000080

    /* The one-millisecond PTT pulse at ticks 3..4 is rejected by debounce. */
    WAIT_ABS_US 4500
    EXPECT32 0x14100044, 0x00000000
    EXPECT32 0x14100040, 0x00000000

    /* Mask B7 before the sustained press beginning at tick 6. */
    WRITE32 0x14100034, 0x00000080
    WAIT_ABS_US 8500
    EXPECT32 0x14100044, 0x00000080
    EXPECT32 0x14100040, 0x00000000
    EXPECT32 0x17000044, 0x00000000
    EXPECT32 0x14100050, 0xffffff7f

    /* Unmasking exposes the already latched edge at both GPIO and PIC. */
    WRITE32 0x14100034, 0x00000000
    EXPECT32 0x14100040, 0x00000080
    EXPECT32 0x17000044, 0x00004000

    /* Edge interrupts are W1C at PORTA_EOI. */
    WRITE32 0x1410004c, 0x00000080
    EXPECT32 0x14100040, 0x00000000
    EXPECT32 0x17000044, 0x00000000

    /* With the pin still low, level-low mode asserts without a new edge. */
    WRITE32 0x14100038, 0x00000000
    EXPECT32 0x14100040, 0x00000080
    EXPECT32 0x17000044, 0x00004000
    WRITE32 0x1410004c, 0x00000080
    EXPECT32 0x14100040, 0x00000080
    EXPECT32 0x17000044, 0x00004000
    WRITE32 0x17000044, 0x00004000
    EXPECT32 0x17000044, 0x00004000

    /* PTT release at tick 10 becomes visible after the debounced samples. */
    WAIT_ABS_US 12500
    EXPECT32 0x14100040, 0x00000000
    EXPECT32 0x17000044, 0x00000000

    /* Both-edge mode overrides falling-only polarity.  The tick-14 press is
       latched while masked, cleared, and unmasked without delivering it. */
    WRITE32 0x14100038, 0x00000080
    WRITE32 0x14100078, 0x00000080
    EXPECT32 0x14100078, 0x00000080
    WRITE32 0x14100034, 0x00000080
    WAIT_ABS_US 16500
    EXPECT32 0x14100044, 0x00000080
    WRITE32 0x1410004c, 0x00000080
    WRITE32 0x14100034, 0x00000000

    /* The tick-17 release is a rising edge.  Falling-only polarity would reject
       it, so vector-46 delivery proves GPIO_INTR_BOTH_EDGE reached the model. */
    lrw r0, vectors
    mtcr r0, vbr
    lrw r0, 0x80000140
    mtcr r0, psr
1:
    br 1b

gpio_isr:
    EXPECT32 0x14100040, 0x00000080
    WRITE32 0x1410004c, 0x00000080
    br pass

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

    .balign 1024
vectors:
    .rept 46
    .long fail
    .endr
    .long gpio_isr
    .rept 17
    .long fail
    .endr
