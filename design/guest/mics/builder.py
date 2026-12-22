"""Cycles variants for the Studio mic builder. The order follows src/renderer/mix/micBuilder.json."""
from pathlib import Path
import json
import sys
import bpy
from math import cos, sin, pi
here = Path(__file__).parent
sys.path.insert(0,str(here))
import product as mic
import lamps
from rig import scene, camera, out, aim, graphite, silver, wire, rubber, purple, rgb, foam, pearl, finish

config = json.loads((here/'../../../src/renderer/mix/micBuilder.json').read_text())
part = mic.part
scene.render.resolution_x = scene.render.resolution_y = 640
scene.cycles.samples = 12
scene.render.use_persistent_data = True
if '--optix' in sys.argv:
    prefs = bpy.context.preferences.addons['cycles'].preferences
    prefs.compute_device_type = 'OPTIX'
    prefs.refresh_devices()
    for device in prefs.devices:
        device.use = device.type == 'OPTIX'
    scene.cycles.device = 'GPU'

# the shared rig lights violet, the pictures here take the source's colour in the app
for o in list(scene.objects):
    if o.type == 'LIGHT':
        bpy.data.objects.remove(o,do_unlink=True)
lamps.hang(aim)
for m,strength in ((purple,1.6),(rgb,.85)):
    s = m.node_tree.nodes.get('Principled BSDF').inputs
    for name,value in (('Base Color',(.05,.05,.055,1)),('Emission Color',(1,1,1,1))):
        for link in list(s[name].links):
            m.node_tree.links.remove(link)
        s[name].default_value = value
    lamps.glows.append((s['Emission Strength'],strength))

# Render a neutral shell and its antialiased coverage in the same pass.
shell = finish('Titanium',(.225,.216,.239),.58,.33,.13)
layer = scene.view_layers[0]
aov = layer.aovs.add()
aov.name = 'Shell'
aov.type = 'VALUE'
mask = shell.node_tree.nodes.new('ShaderNodeOutputAOV')
mask.aov_name = aov.name
mask.inputs['Value'].default_value = 1
scene.compositing_node_group = tree = bpy.data.node_groups.new('Shell matte','CompositorNodeTree')
tree.interface.new_socket(name='Image',in_out='OUTPUT',socket_type='NodeSocketColor')
layers = tree.nodes.new('CompositorNodeRLayers')
result = tree.nodes.new('NodeGroupOutput')
tree.links.new(layers.outputs['Image'],result.inputs[0])
file = tree.nodes.new('CompositorNodeOutputFile')
file.directory = str(out)
file.format.media_type = 'IMAGE'
file.format.file_format = 'PNG'
file.format.color_mode = 'BW'
file.format.color_depth = '8'
file.save_as_render = False
file.file_output_items.new('FLOAT','mask')
tree.links.new(layers.outputs['Shell'],file.inputs[0])

def build(body,head,mount):
    # Anchor the head at the shoulder and the stand at the base of each shell.
    r,shoulder,top = [(.408,.21,1.42),(.568,.29,1.26),(.503,.02,1.47),(.354,.46,1.43),(.616,.12,1.31)][body]
    hanging = mount in (3,4)
    bottom = -1.40 if hanging else (-1.23 if mount==6 else -.788)
    depth = shoulder-bottom
    part((bottom+shoulder)/2,r,depth,graphite,.076 if body!=1 else .185)
    part(shoulder-.059,r+.009,.104,graphite,.019)
    part(bottom+.047,r*.89,.113,graphite,.034)
    mic.ring(shoulder-.131,r-.004,.018,purple)
    if body == 3:
        for i in range(5):
            part(shoulder-.26-i*.077,0,.033,wire,.012,y=-r,box=(.24,.026))
        mic.knob(bottom+.25,-r,.092,silver)
    elif body == 4:
        mic.knob(shoulder-.49,-r+.031,.12,silver)
        for sign in (-1,1):
            part(shoulder-.49,.04,.034,purple,y=-r+.064,x=.273*sign,axis='y')
        mic.ring(bottom+.137,r,.029,wire)
    elif body == 0:
        mic.knob(shoulder-.48,-r,.118,silver)
        part(shoulder-.255,.028,.023,purple,y=-r,axis='y')
    elif body == 1:
        mic.knob(shoulder-.55,-r,.168,graphite)
        for i in range(-2,3):
            part(shoulder-.269,.017,.024,pearl,x=i*.08,y=-r+.016,axis='y')
    else:
        for i in range(3):
            mic.ring(bottom+.165+i*.058,r,.012,wire)
        part(bottom-.026,r*.72,.088,rubber)
    paint = set(mic.root.children)
    # Leave controls and light rings independent of the shell finish.
    paint = [o for o in paint if o.data.materials[0] == graphite]
    h = top-shoulder
    if head == 2:
        part(shoulder+h/2,r+.068,h,foam,min(.285,r*.55))
        part(shoulder+.044,r+.035,.073,rubber,.025)
    elif head == 4:
        mic.grille(shoulder+h/2,r,h,wire,rubber,False,34)
        for i in range(6):
            part(shoulder+.05+i*(h-.10)/5,r+.021,.055,silver,.021)
        for x in (-r,r):
            part(shoulder+h/2,.037,h,silver,x=x)
        paint.append(part(top,r+.026,.097,graphite,.034))
    elif head == 5:
        part(shoulder+.49*h,r+.03,h,foam,min(.46*h,r))
        part(shoulder+.043,r*.86,.105,rubber,.025)
    else:
        dome = head == 1
        mic.grille(shoulder+h/2,r,h,silver if dome else wire,
                   rgb if head==3 else rubber,dome,round(r*(80 if dome else 68)))
        if not dome:
            paint.append(part(top,r+.008,.088,graphite,.031))
            part(top+.047,r*.87,.036,rubber)
    if hanging:
        for sign in (-1,1):
            part(-.32,.196,.24,graphite,x=sign*(r+.054),axis='x')
            part(-.32,.146,.069,wire,x=sign*(r+.18),axis='x')
            part(-.32,.09,.078,graphite,x=sign*(r+.19),axis='x')
        mic.hanger(r+.175,-.32,below=mount==4)
    elif mount == 5:
        mic.base(graphite,.91)
        mic.suspension(-.304,r+.194,.518,wire)
        for sign in (-1,1):
            part(-.304,.106,.336,wire,x=sign*(r+.10),axis='x')
        part(-.919,.133,.388,wire)
    elif mount == 6:
        part(-1.301,.221,.28,wire,.039)
        part(-1.425,.169,.103,rubber)
        mic.root.rotation_euler[1] = -.45
    elif mount == 0:
        mic.base(graphite,.75)
        part(-.905,.144,.32,wire)
    elif mount == 1:
        mic.base(graphite)
        mic.yoke(r+.155,-.27,wire)
    else:
        mic.suspension(-.34,r+.217,.454,rubber)
        for z in (-.57,-.11):
            for a in (0,pi/2,pi,3*pi/2):
                mic.tube([(r*cos(a),r*sin(a),z),((r+.217)*cos(a),(r+.217)*sin(a),z)],.026,wire)
        part(-.851,.146,.202,graphite)
        for a in (-.57,pi+.35,1.38):
            end=(.926*cos(a),.926*sin(a),-1.397)
            mic.tube([(0,0,-.88),end],.055,wire)
            mic.tube([(.88*end[0],.88*end[1],-1.335),end],.073,rubber)
    camera.data.ortho_scale = 3.62 if hanging or mount==2 else 3.40
    return paint

only = [a for a in sys.argv[sys.argv.index('--')+2:] if a.isdigit()]
for mount in range(len(config['mount'])):
    for body in range(len(config['body'])):
        for head in range(len(config['head'])):
            key = f'{body}{head}{mount}'
            # the light comes last, so a stopped run picks up where it was. empty the folder for a fresh one
            if only and key not in only or (out/(key+'-light.png')).exists():
                continue
            bpy.ops.object.empty_add()
            mic.root=bpy.context.object
            for obj in build(body,head,mount):
                obj.data.materials[0] = shell
            file.file_name = key+'-'
            for coloured in (False,True):
                lamps.switch(scene,coloured)
                file.mute = coloured
                image = scene.render.image_settings
                image.file_format = 'PNG' if coloured else 'WEBP'
                image.color_mode = 'BW' if coloured else 'RGBA'
                image.quality = 97
                scene.render.filepath = str(out/(key+('-light.png' if coloured else '.webp')))
                bpy.ops.render.render(write_still=True)
            for obj in list(mic.root.children):
                bpy.data.objects.remove(obj,do_unlink=True)
            bpy.data.objects.remove(mic.root,do_unlink=True)
