"""Import the credited GLBs into the same Cycles rig as the procedural mics."""
from pathlib import Path
import bpy, sys
from mathutils import Vector
from math import radians

here = Path(__file__).parent
sys.path.insert(0,str(here))
from rig import scene, camera, out, graphite, rubber, foam, silver, wire, red, cord
for output in sys.argv[sys.argv.index('--')+2:]:
    name = 'mv7' if output == 'mv7-stand' else output
    scene.view_settings.exposure = {'sm57':1.9,'at2020':2.6,'seiren':.45,'mv7':.55}.get(name,0)
    scene.render.resolution_x = scene.render.resolution_y = 640 if name in ('mv7','shure') else 512
    before = set(scene.objects)
    bpy.ops.import_scene.gltf(filepath=str(out/(name+'.glb')))
    objects = set(scene.objects)-before
    meshes = [o for o in objects if o.type=='MESH']
    bpy.ops.object.empty_add()
    root = bpy.context.object
    for o in objects:
        if not o.parent:
            o.parent = root
    def bounds(o):
        return [o.matrix_world @ Vector(v) for v in o.bound_box]
    def limits(points):
        return [Vector(f(values) for values in zip(*points)) for f in (min,max)]
    bpy.context.view_layer.update()
    lo,hi = limits([p for o in meshes for p in bounds(o)])
    scale = 2.98/max(hi-lo)
    root.scale = (scale,)*3
    root.location = -(hi+lo)*scale/2
    bpy.context.view_layer.update()
    # Remove cables, arm and pop screen so the capsule fills its icon.
    if name in ('nt1','snow'):
        for o in meshes:
            if name == 'snow':
                o.hide_render = o.name.startswith('Cable')
            else:
                o.hide_render = int(o.name.split('_')[1]) not in (4,5,6,7,9,10,12)
        meshes = [o for o in meshes if not o.hide_render]
    angles = {'sm57':(0,32,0), 'sm58':(0,-38,0), 'at2020':(0,-73,0),
              'bm800':(0,-12,0), 'mv7':(18,180,-34) if output == 'mv7' else (-12,0,-34), 'samson':(0,0,45)}
    if name in angles:
        root.rotation_euler = tuple(map(radians,angles[name]))
        root.location = root.rotation_euler.to_matrix() @ root.location
    if name == 'seiren':
        for o in meshes:
            if o.name in ('Object_10','Object_11','Object_12'):
                o.data.materials[0] = wire
            elif o.name == 'Object_14':
                o.data.materials[0] = red
    if name == 'mv7':
        for o in meshes:
            if 'pop filter' in o.name:
                o.data.materials[0] = foam
            elif 'body' in o.name:
                o.data.materials[0] = graphite
    if name == 'yeti2':
        for o in meshes:
            index = int(o.name.split('_')[-1])
            o.data.materials[0] = rubber if index in (2,8,11,12) else silver
    if name == 'quad':
        for o in meshes:
            mat = graphite
            if o.name.startswith('foam'): mat = red
            elif o.name.startswith('Thread'): mat = cord
            elif o.name.startswith(('mute','Volume')): mat = rubber
            elif o.name.startswith(('net','screw')): mat = wire
            o.data.materials[0] = mat
    if name == 'shure':
        for o in meshes:
            if o.name == 'Object_8': o.data.materials[0] = foam
            elif o.name != 'Object_7': o.data.materials[0] = graphite
        root.rotation_euler = (0,radians(231),radians(53))
        root.location = root.rotation_euler.to_matrix() @ root.location
    # Fit the projected silhouette, including stands and tilted mounts.
    bpy.context.view_layer.update()
    view = camera.matrix_world.inverted()
    projected = []
    for o in meshes:
        transform = view @ o.matrix_world
        projected.extend(transform @ v.co for v in o.data.vertices)
    low,high = limits(projected)
    mid = (low+high)/2
    root.location -= camera.matrix_world.to_3x3() @ Vector((mid.x,mid.y,0))
    camera.data.ortho_scale = max((high-low)[:2]) / .91
    scene.render.filepath = str(out/(output+'.png'))
    bpy.ops.render.render(write_still=True)
    for o in objects|{root}:
        bpy.data.objects.remove(o,do_unlink=True)
