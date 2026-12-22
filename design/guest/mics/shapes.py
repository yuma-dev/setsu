"""The generic pictures: six mic shapes, a headset, a webcam and a clip-on. Run via render.cjs --shapes."""
import sys
from pathlib import Path
from math import sin, cos, pi

sys.path.insert(0,str(Path(__file__).parent))
import studio
from studio import *

def rgb_desk():
    sheet = punched('Lit grille',(.03,.03,.032),.066,.36,glow=1.15)
    studio.root.rotation_euler[2] = -.15
    lathe(rounded([(.001,-.92),(.34,-.92),(.4,-.86),(.43,-.7),(.43,-.02),(.455,.0),(.455,.07),(.43,.09)],.03),plastic)
    lathe([(.43,.07),(.43,1.32)],sheet)
    lathe(rounded([(.43,1.29),(.455,1.31),(.455,1.42),(.4,1.49),(.001,1.5)],.04),plastic)
    ring(1.492,.2,.006,gunmetal)
    halo(0,-.62,-.425,.1,led,.01)
    rod(.082,.05,plastic,(0,-.425,-.62),'y')
    # two hoops hold the body on rubber bands
    for z in (-.18,-.5):
        lathe(rounded([(.56,z-.035),(.625,z-.035),(.625,z+.035),(.56,z+.035),(.56,z-.035)],.015),plastic)
        for k in range(4):
            a = k*pi/2+pi/4
            rod(.05,.2,plastic,(.5*cos(a),.5*sin(a),z),(cos(a),sin(a),0))
    wires([[(.6*cos(a),.6*sin(a),-.18),(.46*cos(a+t),.46*sin(a+t),-.34),(.6*cos(a),.6*sin(a),-.5)] for k in range(4) for a in [k*pi/2] for t in (-.3,.3)],.019,rubber)
    with group((0,.1,-1.2),(pi/2,0,0)):
        rim(.36,.86,.06,.1,.09,plastic)
    foot(-1.64,.68,.07,plastic)

def broadcast():
    up,across = lying(-.16)
    slab(.02,1.36,1.02,1.02,.51,foam,.17,.03)
    lathe(rounded([(.44,.05),(.5,.04),(.505,-.1),(.49,-.12)],.01),rubber)
    ring(-.125,.487,.013,led)
    lathe(rounded([(.47,-.14),(.495,-.16),(.495,-.98),(.485,-1.0),(.485,-1.02),(.495,-1.04),(.495,-1.2),(.45,-1.27),(.3,-1.29),(.001,-1.29)],.02),coat)
    rod(.13,.16,gunmetal,(0,0,-1.34))
    pivot = Vector((0,0,-.55))
    w,gap = .6,.3
    pts = [pivot+Vector((-w,0,0))]
    for side in (-1,1):
        for i in range(17):
            a = (i if side<0 else 16-i)*pi/32
            pts.append(pivot+Vector((side*(w-.34+.34*cos(a)),0,0))+up*(w+gap-.34+.34*sin(a)))
    strap(pts+[pivot+Vector((w,0,0))],across*.13,coat,.05)
    for side in (-1,1):
        bolt(side*.68,-.55,.13,plastic,.16)
        rod(.17,.06,rubber,(side*.54,0,-.55),'x')
    end = pivot+up*(w+gap)
    for a,b,r,m in [(-.03,.07,.17,coat),(.05,.42,.115,plastic),(.36,.46,.14,coat),(.46,.5,.12,steel)]:
        rod(r,b-a,m,end+up*(a+b)/2,up)
    cable = [(0,0,-1.4),Vector((0,0,-1.72))+up*.05,Vector((0,0,-1.8))+up*.4,pivot+up*(w+gap+.1)-Vector((0,0,.75)),end+up*.42-Vector((0,0,.2))]
    wires([bend(cable)],.03,rubber)

def condenser():
    studio.root.rotation_euler = (-.05,.17,0)
    lathe(rounded([(.001,-1.42),(.17,-1.42),(.17,-1.24),(.3,-1.22),(.36,-1.15),(.45,-.95),(.46,-.9),(.46,.2),(.445,.23)],.03),coat)
    ring(-.9,.462,.006,rubber)
    lathe(rounded([(.42,.2),(.475,.22),(.475,.29),(.42,.31)],.012),alu)
    lathe([(.35,.25),(.35,1.36)],rubber)
    # the capsule shows as a pale disc behind the mesh
    rod(.24,.06,alu,(0,-.33,.82),'y')
    mesh_wall(.29,1.36,.88,.88,.44,steel,.05,.0095)
    for x in (-.45,.45):
        slab(.27,1.38,.05,.2,.02,coat,.01,.01).location.x = x
    lathe(rounded([(.4,1.34),(.475,1.35),(.475,1.44),(.42,1.5),(.001,1.52)],.045),coat)
    rod(.035,.03,led,(0,-.455,.02),'y')
    for k in range(3):
        a = -pi/2+(k-1)*.5
        rod(.02,.14,steel,(.09*cos(a),.09*sin(a),-1.42))

def compact():
    studio.root.rotation_euler[2] = -.12
    with group((0,0,.32),(-.1,0,0)):
        lathe([(.53*sin(a),-.2-.62*cos(a)) for a in [i*pi/40 for i in range(21)]]+[(.53,.1)],plastic)
        lathe(rounded([(.5,.06),(.55,.08),(.55,.18),(.5,.2)],.014),plastic)
        ring(.125,.549,.012,led)
        lathe([(.47,.15)]+[(.47*cos(a),.62+.47*sin(a)) for a in [i*pi/40 for i in range(20)]],rubber)
        mesh_dome(.62,.515,gunmetal,20,.0105,.44)
        dial(0,-.2,-.515,.1,plastic,.06)
    rod(.085,.55,plastic,(0,0,-.82))
    lathe(rounded([(.085,-.98),(.13,-1.0),(.15,-1.12),(.085,-1.16)],.02),rubber)
    foot(-1.42,.62,.08,plastic,(.1,-1.1))

def handheld():
    studio.root.rotation_euler = (0,-.72,.1)
    lathe(rounded([(.001,-1.72),(.17,-1.72),(.185,-1.7),(.185,-1.56),(.2,-1.54),(.215,-1.5),(.33,.12),(.34,.3),(.36,.36),(.36,.42),(.3,.45)],.02),coat)
    lathe(rounded([(.186,-1.7),(.196,-1.69),(.196,-1.58),(.186,-1.57)],.006),steel)
    lathe(rounded([(.3,.4),(.36,.43),(.4,.5),(.4,.56),(.3,.58)],.02),alu)
    with group((0,0,.86)):
        lathe([(.44*sin(a),-.44*cos(a)) for a in [i*pi/40 for i in range(41)]][1:-1],foam)
        mesh_dome(0,.475,steel,22,.0095)
        mesh_dome(0,.475,steel,22,.0095,0,True)
        lathe(rounded([(.46,-.05),(.495,-.045),(.495,.045),(.46,.05)],.012),alu)
    slab(-.05,.05,.12,.3,.05,rubber,.01,.01).matrix_world = Matrix.Translation((0,-.3,-.3)) @ Matrix.Rotation(pi/2+.07,4,'X')
    rod(.028,.05,led,(0,-.345,-.27),'y')

def flat():
    sheet = punched('Fine sheet',(.035,.035,.038),.036,.31)
    studio.root.rotation_euler[2] = -.2
    with group((0,0,.32),(-.09,0,0)):
        slab(-.98,.06,1.04,.64,.24,plastic,.004,.1)
        slab(.06,1.36,1.04,.64,.24,sheet,.1,.004)
        lathe([(.001,0),(.001,.01)],plastic)
        dial(0,-.55,-.315,.13,plastic,.08)
        halo(0,-.55,-.325,.165,led,.011)
        for i in range(-2,3):
            rod(.014,.012,led,(i*.09,-.321,-.24),'y')
    fork(.6,.32,-.86,plastic,.09,.3,.05)
    for side in (-1,1):
        bolt(side*.68,.32,.11,plastic,.16)
        rod(.05,.14,plastic,(side*.56,0,.32),'x')
    rod(.055,.78,plastic,(0,0,-1.22))
    rod(.08,.08,plastic,(0,0,-.88))
    foot(-1.7,.62,.05,plastic)

def headset():
    studio.root.rotation_euler[2] = -.62
    arch = [i*pi/40 for i in range(-3,44)]
    def over(r,squash=1.12):
        return [(r*cos(a),0,.35+r*squash*sin(a)) for a in arch]
    strap(over(1.02),(0,.17,0),plastic,.05)
    strap([(.93*cos(a),0,.35+.93*1.12*sin(a)) for a in [pi*.2+i*pi*.6/24 for i in range(25)]],(0,.16,0),cushion,.13,.05)
    for s in (-1,1):
        rod(.045,.42,alu,(s*.98,0,.14),'z')
        strap([(s*1.01,0,.12),(s*1.0,0,.0),(s*.96,0,-.02)],(0,.13,0),plastic,.07)
        with group((s*.86,0,-.42),(0,s*(pi/2+.06),0)):
            slab(-.02,.2,1.16,.92,.44,plastic,.09,.03)
            slab(.18,.225,.72,.56,.27,coat,.02,.01)
            for w,h,z in ((.8,.62,.196),):
                wires([[(*(b+n*.3),z) for b,n in outline(w,h,.3)]+[(*(outline(w,h,.3)[0][0]+outline(w,h,.3)[0][1]*.3),z)]],.009,led)
            slab(-.05,-.01,1.1,.86,.41,rubber,.01,.01)
            slab(-.3,-.04,1.12,.88,.42,cushion,.11,.11)
    boom = [(-1.0,-.32,-.78),(-1.0,-.62,-1.02),(-.86,-.98,-1.16),(-.52,-1.24,-1.2)]
    wires([bend(boom)],.034,plastic)
    rod(.07,.12,plastic,(-1.0,-.28,-.74),(0,-.8,-.6))
    with group((-.4,-1.29,-1.2),(0,pi/2,.42)):
        slab(-.17,.17,.2,.2,.1,foam,.08,.08)

def webcam():
    studio.root.rotation_euler[2] = -.3
    with group((0,0,.2),(pi/2-.05,0,0)):
        slab(-.36,.3,2.5,.86,.4,plastic,.1,.14)
        slab(.24,.318,2.24,.62,.3,glass,.02,.01)
        lathe(rounded([(.001,.3),(.33,.3),(.33,.4),(.3,.43),(.26,.43),(.24,.36),(.001,.35)],.014),coat)
        lathe([(.23*sin(a)+.0005,.335+.05*cos(a)) for a in [pi/2-i*pi/24 for i in range(13)]],glass)
        halo_at = [(.285*cos(a*pi/32),.285*sin(a*pi/32),.432) for a in range(65)]
        wires([halo_at],.007,led)
        for s in (-1,1):
            for k in range(4):
                for j in range(3):
                    rod(.016,.01,rubber,(s*(.68+k*.075),(j-1)*.075,.32))
        rod(.02,.01,led,(.5,0,.321))
    slab(-.36,-.2,.62,.42,.08,plastic,.02,.02)
    with group((0,.02,-.38),(.12,0,0)):
        slab(-.08,.04,1.0,.62,.12,plastic,.03,.03)
        slab(-.62,-.04,.9,.09,.04,plastic,.02,.02).location.y = .26
        slab(-.13,-.075,.88,.5,.1,rubber,.01,.01)

def clip_on():
    sheet = punched('Mic port',(.05,.05,.055),.045,.33)
    studio.root.rotation_euler = (0,.12,-.45)
    with group((0,0,0),(pi/2,0,0)):
        slab(-.2,.2,1.5,1.5,.34,plastic,.07,.07)
        slab(.19,.206,1.3,1.3,.26,coat,.006,.004)
        slab(.2,.222,.5,.5,.248,sheet,.006,.004).location = (-.0,.18,0)
        wires([[(.275*cos(a*pi/32),.18+.275*sin(a*pi/32),.212) for a in range(65)]],.01,led)
        for i in range(3):
            rod(.022,.012,led if i==0 else rubber,((i-1)*.13,-.36,.21))
        # the spring clip on the back
        slab(-.44,-.36,.6,1.24,.1,alu,.02,.02).location.y = -.12
        rod(.09,.52,plastic,(0,.5,-.3),'x')
    lathe(rounded([(.12,.74),(.15,.75),(.15,.79),(.11,.8)],.01),steel)
    wires([bend([(0,0,.78),(.0,0,1.02),(.24,0,1.24),(.66,.02,1.16),(.98,.04,.72),(1.12,.04,.1)])],.026,rubber)
    with group((1.14,.04,-.12),(0,.1,0)):
        rod(.07,.24,plastic,(0,0,.06))
        slab(-.3,-.02,.24,.24,.12,foam,.09,.1)

SHAPES = {'shape-rgb-desk':rgb_desk,'shape-broadcast':broadcast,'shape-condenser':condenser,'shape-compact-usb':compact,
          'shape-handheld':handheld,'shape-flat-grille':flat,'headset':headset,'webcam':webcam,'clip-on':clip_on}

if __name__ == '__main__':
    for name in sys.argv[sys.argv.index('--')+2:] or SHAPES:
        picture(name,SHAPES[name])
