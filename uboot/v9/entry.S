.section .text.enter,"ax"
.global enter
enter:
    cbz x0, 1f
    stp x0,x1,[sp,#-32]!
    str x30,[sp,#16]
    bl draw
    mov w9,w0
    ldr x30,[sp,#16]
    ldp x0,x1,[sp],#32
    cbnz w9,1f
    b original
1:  ret
